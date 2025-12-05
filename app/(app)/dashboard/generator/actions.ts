"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { getOpenAIClient } from "@/lib/openai/client";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { ResumeSchema } from "@/lib/resume/schema";
import { getTemplateById } from "@/lib/resume/templates";
import type { JobDescription } from "@/types/database";

const generateSchema = z.object({
  jobDescriptionId: z.string().uuid({
    message: "Select a job description.",
  }),
  title: z
    .string()
    .max(120, "Resume title should be under 120 characters.")
    .optional()
    .or(z.literal("")),
  templateId: z.string().min(1, "Select a template.").default("cs"),
});

export type GenerateState =
  | { status: "error"; message: string }
  | { status: "success"; resumeId?: string; message: string };

const initialState: GenerateState = { status: "success", message: "", resumeId: undefined };

/**
 * Batch score relevance of multiple items against a job description using AI
 */
async function scoreRelevanceBatch(
  items: Array<{
    id: string;
    type: "experience" | "education" | "skill" | "project";
    content: string;
  }>,
  jobDescription: string
): Promise<Map<string, number>> {
  if (items.length === 0) return new Map();
  
  const openai = getOpenAIClient();
  
  const itemsList = items.map((item, idx) => 
    `${idx + 1}. [${item.type.toUpperCase()}] ${item.content.substring(0, 500)}`
  ).join("\n\n");
  
  const prompt = `Rate the relevance of each item below to the job description on a scale of 0-100.

Job Description:
${jobDescription.substring(0, 2000)}

Items to score:
${itemsList}

Respond with ONLY a JSON object mapping item numbers (1, 2, 3, etc.) to scores (0-100), like: {"1": 85, "2": 42, "3": 90}`;

  try {
    const response = await openai.responses.create({
      model: "gpt-4o-mini",
      temperature: 0,
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: prompt }],
        },
      ],
      text: { format: { type: "json_object" } },
    });

    const text =
      (response.output_text ?? "").trim() ||
      (Array.isArray(response.output)
        ? response.output
            .map((item) =>
              "content" in item && Array.isArray(item.content)
                ? item.content
                    .map((chunk) =>
                      typeof chunk === "string"
                        ? chunk
                        : "text" in chunk
                        ? chunk.text
                        : ""
                    )
                    .join("")
                : ""
            )
            .join("")
        : "");

    const scores = JSON.parse(text || "{}");
    const result = new Map<string, number>();
    
    items.forEach((item, idx) => {
      const score = parseInt(scores[String(idx + 1)] || scores[idx + 1] || "50", 10);
      result.set(item.id, Math.max(0, Math.min(100, score)));
    });
    
    return result;
  } catch (error) {
    console.warn(`Failed to score batch, defaulting to 50 for all:`, error);
    // Default to medium relevance if scoring fails
    const result = new Map<string, number>();
    items.forEach(item => result.set(item.id, 50));
    return result;
  }
}

/**
 * Automatically select the most relevant items based on job description
 */
async function selectRelevantItems(
  jobDescription: { job_text: string; role_title: string | null; company: string | null },
  allExperiences: Array<{ id: string; organization: string | null; role_title: string | null; achievements: string[] | null; summary: string | null }>,
  allEducation: Array<{ id: string; institution: string | null; degree: string | null; field_of_study: string | null }>,
  allSkills: Array<{ id: string; category: string | null; skills: string[] | null }>,
  allProjects: Array<{ id: string; title: string; summary: string | null; highlights: string[] | null }>
): Promise<{
  experiences: string[];
  education: string[];
  skills: string[];
  projects: string[];
}> {
  const jobText = `${jobDescription.role_title || ""} ${jobDescription.company || ""} ${jobDescription.job_text}`.trim();

  // Batch score all items for efficiency
  const experienceItems = allExperiences.map((exp) => ({
    id: exp.id,
    type: "experience" as const,
    content: `${exp.organization || ""} ${exp.role_title || ""} ${exp.summary || ""} ${(exp.achievements || []).join(" ")}`.trim(),
  }));

  const educationItems = allEducation.map((edu) => ({
    id: edu.id,
    type: "education" as const,
    content: `${edu.institution || ""} ${edu.degree || ""} ${edu.field_of_study || ""}`.trim(),
  }));

  const skillItems = allSkills.map((skill) => ({
    id: skill.id,
    type: "skill" as const,
    content: `${skill.category || ""} ${(skill.skills || []).join(" ")}`.trim(),
  }));

  const projectItems = allProjects.map((proj) => ({
    id: proj.id,
    type: "project" as const,
    content: `${proj.title} ${proj.summary || ""} ${(proj.highlights || []).join(" ")}`.trim(),
  }));

  // Score all batches in parallel
  const [experienceScoresMap, educationScoresMap, skillScoresMap, projectScoresMap] = await Promise.all([
    scoreRelevanceBatch(experienceItems, jobText),
    scoreRelevanceBatch(educationItems, jobText),
    scoreRelevanceBatch(skillItems, jobText),
    scoreRelevanceBatch(projectItems, jobText),
  ]);

  // Convert maps to arrays
  const experienceScores = Array.from(experienceScoresMap.entries()).map(([id, score]) => ({ id, score }));
  const educationScores = Array.from(educationScoresMap.entries()).map(([id, score]) => ({ id, score }));
  const skillScores = Array.from(skillScoresMap.entries()).map(([id, score]) => ({ id, score }));
  const projectScores = Array.from(projectScoresMap.entries()).map(([id, score]) => ({ id, score }));

  // Select top-scoring items (top 5-7 experiences, top 2-3 education, top 3-5 skills, top 3-5 projects)
  const topExperiences = experienceScores
    .sort((a, b) => b.score - a.score)
    .slice(0, 7)
    .filter(item => item.score >= 30) // Only include if relevance >= 30%
    .map(item => item.id);

  const topEducation = educationScores
    .sort((a, b) => b.score - a.score)
    .slice(0, 3)
    .filter(item => item.score >= 20)
    .map(item => item.id);

  const topSkills = skillScores
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .filter(item => item.score >= 40)
    .map(item => item.id);

  const topProjects = projectScores
    .sort((a, b) => b.score - a.score)
    .slice(0, 5)
    .filter(item => item.score >= 30)
    .map(item => item.id);

  console.log(`Auto-selected: ${topExperiences.length} experiences, ${topEducation.length} education, ${topSkills.length} skills, ${topProjects.length} projects`);

  return {
    experiences: topExperiences,
    education: topEducation,
    skills: topSkills,
    projects: topProjects,
  };
}

export async function generateResume(
  _prevState: GenerateState = initialState,
  formData: FormData
): Promise<GenerateState> {
  void _prevState;
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { status: "error", message: "You need to sign in again." };
  }

  const parsed = generateSchema.safeParse({
    jobDescriptionId: formData.get("jobDescriptionId"),
    title: formData.get("title"),
    templateId: formData.get("templateId") || "cs",
  });

  if (!parsed.success) {
    const message =
      parsed.error.issues?.[0]?.message ?? "Check your selection and try again.";
    return { status: "error", message };
  }

  const { jobDescriptionId, title, templateId } = parsed.data;

  const jobDescriptionPromise = supabase
    .from("job_descriptions")
    .select("*")
    .eq("id", jobDescriptionId)
    .eq("user_id", user.id)
    .maybeSingle();

  // Fetch user profile for name, email, phone, etc.
  const profilePromise = supabase
    .from("profiles")
    .select("*")
    .eq("id", user.id)
    .maybeSingle();

  // Fetch job description, profile, and ALL available data
  const [jobDescriptionRes, profileRes, allProjectsRes, allExperiencesRes, allEducationRes, allSkillsRes] =
    await Promise.all([
      jobDescriptionPromise,
      profilePromise,
      supabase
        .from("project_records")
        .select("*")
        .eq("user_id", user.id)
        .order("updated_at", { ascending: false }),
      supabase
        .from("experience_records")
        .select("*")
        .eq("user_id", user.id)
        .order("start_date", { ascending: false }),
      supabase
        .from("education_records")
        .select("*")
        .eq("user_id", user.id)
        .order("start_date", { ascending: false }),
      supabase
        .from("skill_records")
        .select("*")
        .eq("user_id", user.id)
        .order("created_at", { ascending: false }),
    ]);

  if (allProjectsRes?.error) {
    console.error("Failed to fetch projects:", allProjectsRes.error);
    return { status: "error", message: "Unable to load projects." };
  }

  if (allExperiencesRes?.error) {
    console.error("Failed to fetch experiences:", allExperiencesRes.error);
    return { status: "error", message: "Unable to load experience entries." };
  }

  if (allEducationRes?.error) {
    console.error("Failed to fetch education:", allEducationRes.error);
    return { status: "error", message: "Unable to load education entries." };
  }

  if (allSkillsRes?.error) {
    console.error("Failed to fetch skills:", allSkillsRes.error);
    return { status: "error", message: "Unable to load skill groups." };
  }

  if (jobDescriptionRes.error || !jobDescriptionRes.data) {
    return { status: "error", message: "Job description not found." };
  }

  const jobDescription = jobDescriptionRes.data;

  const allProjects = allProjectsRes?.data ?? [];
  const allExperiences = allExperiencesRes?.data ?? [];
  const allEducation = allEducationRes?.data ?? [];
  const allSkills = allSkillsRes?.data ?? [];

  if (!allExperiences.length && !allProjects.length) {
    return {
      status: "error",
      message:
        "Add experiences or projects to your library first. Import a resume or add entries manually.",
    };
  }

  // Automatically select the most relevant items based on job description
  const selected = await selectRelevantItems(
    jobDescription,
    allExperiences,
    allEducation,
    allSkills,
    allProjects
  );

  // Fetch the selected items
  const [selectedProjectsRes, selectedExperiencesRes, selectedEducationRes, selectedSkillsRes] = await Promise.all([
    selected.projects.length > 0
      ? supabase
          .from("project_records")
          .select("*")
          .in("id", selected.projects)
          .eq("user_id", user.id)
      : { data: [], error: null },
    selected.experiences.length > 0
      ? supabase
          .from("experience_records")
          .select("*")
          .in("id", selected.experiences)
          .eq("user_id", user.id)
      : { data: [], error: null },
    selected.education.length > 0
      ? supabase
          .from("education_records")
          .select("*")
          .in("id", selected.education)
          .eq("user_id", user.id)
      : { data: [], error: null },
    selected.skills.length > 0
      ? supabase
          .from("skill_records")
          .select("*")
          .in("id", selected.skills)
          .eq("user_id", user.id)
      : { data: [], error: null },
  ]);

  const projects = selectedProjectsRes.data ?? [];
  const experiences = selectedExperiencesRes.data ?? [];
  const education = selectedEducationRes.data ?? [];
  const skills = selectedSkillsRes.data ?? [];

  if (!experiences.length && !projects.length) {
    return {
      status: "error",
      message:
        "No relevant experiences or projects found for this job description. Try adding more entries to your library.",
    };
  }

  const template = (await getTemplateById(templateId)) || (await getTemplateById("cs"))!;
  const profile = profileRes.data;
  const userInfo = {
    name: profile?.full_name || user.user_metadata?.full_name || user.email?.split("@")[0] || "Your Name",
    email: user.email || "",
    phone: (profile as any)?.phone || user.user_metadata?.phone || "",
    location: profile?.location || user.user_metadata?.location || "",
    links: ((profile as any)?.links as Array<{ label: string; url: string }>) || [],
  };
  
  // Analyze job role for role-specific customization
  const roleAnalysis = await analyzeJobRole(jobDescription);
  
  const prompt = buildPrompt(
    jobDescription,
    projects,
    experiences,
    education,
    skills,
    templateId,
    template,
    userInfo,
    roleAnalysis
  );
  const openai = getOpenAIClient();

  let structuredResume;
  let rawResponse: unknown;

  try {
    const response = await openai.responses.create({
      model: "gpt-4o-mini",
      temperature: 0,
      input: [
        {
          role: "system",
          content: [{ type: "input_text", text: prompt }],
        },
      ],
      text: { format: { type: "json_object" } },
    });

    rawResponse = response;

    const text = Array.isArray(response.output)
      ? response.output
          .map((item) =>
            "content" in item && Array.isArray(item.content)
              ? item.content
                  .map((chunk) =>
                    typeof chunk === "string"
                      ? chunk
                      : "text" in chunk
                      ? chunk.text
                      : ""
                  )
                  .join("")
              : ""
          )
          .join("")
      : (response as unknown as { output_text?: string }).output_text ?? "";

    if (!text.length) {
      throw new Error("OpenAI response did not include text output.");
    }

    const parsedJson = JSON.parse(text);
    const validation = ResumeSchema.safeParse(parsedJson);
    if (!validation.success) {
      throw new Error(
        `Resume JSON validation failed: ${validation.error.message}`
      );
    }

    structuredResume = validation.data;
  } catch (error) {
    console.error("OpenAI resume generation failed:", error);

    await (supabase
      .from("resume_activity_log") as any)
      .insert({
        event: "generation_failed",
        metadata: {
          jobDescriptionId,
          projectIds: selected.projects,
          experienceIds: selected.experiences,
          educationIds: selected.education,
          skillIds: selected.skills,
          error: error instanceof Error ? error.message : String(error),
        },
      });

    return {
      status: "error",
      message: "AI generation failed. Try again in a moment.",
    };
  }

  const { data: resume, error: resumeError } = await (supabase
    .from("resumes") as any)
    .insert({
      user_id: user.id,
      title:
        title && title.length
          ? title
          : `${(jobDescription as JobDescription).role_title ?? "Tailored"} Resume`,
      status: "generated",
      format: "pdf",
      template_id: templateId,
      structured_content: structuredResume,
      ai_prompt: {
        jobDescriptionId,
        projectIds: selected.projects,
        experienceIds: selected.experiences,
        educationIds: selected.education,
        skillIds: selected.skills,
        prompt,
      },
      ai_response: rawResponse,
      job_description_id: (jobDescription as JobDescription).id,
      job_target_id: null,
    })
    .select()
    .maybeSingle();

  if (resumeError || !resume) {
    console.error("Failed to store generated resume:", resumeError);
    return {
      status: "error",
      message: "Could not store the generated resume.",
    };
  }

    await (supabase.from("resume_activity_log") as any).insert({
      resume_id: resume.id,
      event: "generation_completed",
      metadata: {
        jobDescriptionId: (jobDescription as JobDescription).id,
        projectIds: selected.projects,
        experienceIds: selected.experiences,
        educationIds: selected.education,
        skillIds: selected.skills,
      },
    });

  revalidatePath("/dashboard/resumes");

  return {
    status: "success",
    resumeId: resume.id,
    message: "Resume generated successfully.",
  };
}

/**
 * Analyze job description to determine role type and key requirements
 */
async function analyzeJobRole(
  jobDescription: {
    role_title: string | null;
    company: string | null;
    job_text: string;
    keywords: string[] | null;
  }
): Promise<{
  roleType: string;
  keyRequirements: string[];
  prioritySkills: string[];
  emphasisAreas: string[];
}> {
  const openai = getOpenAIClient();
  
  const prompt = `Analyze this job description and identify:
1. Role type (e.g., "Investment Banking", "Software Engineering", "Quantitative Finance", "Data Science", "Consulting", "Product Management", etc.)
2. Top 5-7 key requirements/skills
3. Priority skills that should be emphasized
4. Areas to emphasize (e.g., "technical skills", "leadership", "analytical ability", "communication", "financial modeling", etc.)

Job Title: ${jobDescription.role_title || "N/A"}
Company: ${jobDescription.company || "N/A"}
Job Description:
${jobDescription.job_text.substring(0, 3000)}

Keywords: ${jobDescription.keywords?.join(", ") || "None"}

Respond with ONLY a JSON object:
{
  "roleType": "string (specific role category)",
  "keyRequirements": ["requirement1", "requirement2", ...],
  "prioritySkills": ["skill1", "skill2", ...],
  "emphasisAreas": ["area1", "area2", ...]
}`;

  try {
    const response = await openai.responses.create({
      model: "gpt-4o-mini",
      temperature: 0,
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: prompt }],
        },
      ],
      text: { format: { type: "json_object" } },
    });

    const text = Array.isArray(response.output)
      ? response.output
          .map((item) =>
            "content" in item && Array.isArray(item.content)
              ? item.content
                  .map((chunk) =>
                    typeof chunk === "string"
                      ? chunk
                      : "text" in chunk
                      ? chunk.text
                      : ""
                  )
                  .join("")
              : ""
          )
          .join("")
      : (response as unknown as { output_text?: string }).output_text ?? "";

    const analysis = JSON.parse(text || "{}");
    
    return {
      roleType: analysis.roleType || "General",
      keyRequirements: Array.isArray(analysis.keyRequirements) ? analysis.keyRequirements : [],
      prioritySkills: Array.isArray(analysis.prioritySkills) ? analysis.prioritySkills : [],
      emphasisAreas: Array.isArray(analysis.emphasisAreas) ? analysis.emphasisAreas : [],
    };
  } catch (error) {
    console.warn("Failed to analyze job role, using defaults:", error);
    return {
      roleType: "General",
      keyRequirements: [],
      prioritySkills: [],
      emphasisAreas: [],
    };
  }
}

function buildPrompt(
  jobDescription: {
    role_title: string | null;
    company: string | null;
    location: string | null;
    seniority: string | null;
    source_url: string | null;
    job_text: string;
    keywords: string[] | null;
  },
  projects: {
    title: string;
    summary: string | null;
    highlights: string[] | null;
    tags: string[] | null;
  }[],
  experiences: {
    organization: string | null;
    role_title: string | null;
    location: string | null;
    start_date: string | null;
    end_date: string | null;
    is_current: boolean | null;
    summary: string | null;
    achievements: string[] | null;
  }[],
  education: {
    institution: string | null;
    degree: string | null;
    field_of_study: string | null;
    start_date: string | null;
    end_date: string | null;
    achievements: string[] | null;
  }[],
  skills: {
    category: string | null;
    skills: string[] | null;
  }[],
  templateId: string,
  template: Awaited<ReturnType<typeof getTemplateById>>,
  userInfo: {
    name: string;
    email: string;
    phone: string;
    location: string;
    links: Array<{ label: string; url: string }>;
  },
  roleAnalysis: {
    roleType: string;
    keyRequirements: string[];
    prioritySkills: string[];
    emphasisAreas: string[];
  }
) {
  const jobSummary = [
    jobDescription.role_title ? `Role: ${jobDescription.role_title}` : null,
    jobDescription.company ? `Company: ${jobDescription.company}` : null,
    jobDescription.location ? `Location: ${jobDescription.location}` : null,
    jobDescription.seniority ? `Seniority: ${jobDescription.seniority}` : null,
    jobDescription.source_url ? `Source: ${jobDescription.source_url}` : null,
  ]
    .filter(Boolean)
    .join("\n");

  const jobText = jobDescription.job_text
    ? jobDescription.job_text
    : "No job description provided.";

  const jobKeywords = jobDescription.keywords?.length
    ? jobDescription.keywords.join(", ")
    : "No specific skills provided.";

  const projectDetails =
    projects.length > 0
      ? projects
          .map((project, index) => {
            const highlights = project.highlights?.length
              ? project.highlights.map((item, idx) => `  Bullet ${idx + 1}: ${item}`).join("\n")
              : "No highlights provided.";

            const tags = project.tags?.length
              ? `Tags: ${project.tags.join(", ")}`
              : "";

            return `Project ${index + 1}:
Title: ${project.title}
Summary: ${project.summary ?? "N/A"}
${tags}
Highlights (use each bullet EXACTLY as written, one per resume item):
${highlights}`;
          })
          .join("\n\n")
      : "No standalone project records selected.";

  const experienceDetails =
    experiences.length > 0
      ? experiences
          .map((experience, index) => {
            const achievements = experience.achievements?.length
              ? experience.achievements.map((item, idx) => `  Bullet ${idx + 1}: ${item}`).join("\n")
              : "No bullet achievements provided.";

            return `Experience ${index + 1}:
Role: ${experience.role_title ?? "N/A"}
Organization: ${experience.organization ?? "N/A"}
Location: ${experience.location ?? "N/A"}
Dates: ${experience.start_date ?? "?"} – ${
              experience.is_current ? "Present" : experience.end_date ?? "?"
            }
Summary: ${experience.summary ?? "N/A"}
Achievements (use each bullet EXACTLY as written, one per resume item):
${achievements}`;
          })
          .join("\n\n")
      : "No structured experience entries selected.";

  const educationDetails =
    education.length > 0
      ? education
          .map((item, index) => {
            const highlights = item.achievements?.length
              ? item.achievements.map((ach, idx) => `  Bullet ${idx + 1}: ${ach}`).join("\n")
              : "No highlights provided.";

            return `Education ${index + 1}:
Institution: ${item.institution ?? "N/A"}
Degree: ${item.degree ?? "N/A"}
Field of study: ${item.field_of_study ?? "N/A"}
Dates: ${item.start_date ?? "?"} – ${item.end_date ?? "?"}
Highlights (use each bullet EXACTLY as written, one per resume item):
${highlights}`;
          })
          .join("\n\n")
      : "No education entries selected.";

  const skillDetails =
    skills.length > 0
      ? skills
          .map((group, index) => {
            const list = group.skills?.length
              ? group.skills.join(", ")
              : "No skills listed.";
            return `Skill group ${index + 1} (${group.category ?? "General"}):
${list}`;
          })
          .join("\n\n")
      : "No additional skill groups selected.";

  return [
    "You are an expert resume writer.",
    "Use the latest best practices for ATS-friendly resumes tailored to the job description.",
    "",
    "USER INFORMATION (USE THESE EXACT VALUES - DO NOT MAKE UP NAMES OR CONTACT INFO):",
    `Name: ${userInfo.name}`,
    `Email: ${userInfo.email || "Not provided"}`,
    `Phone: ${userInfo.phone || "Not provided"}`,
    `Location: ${userInfo.location || "Not provided"}`,
    userInfo.links && userInfo.links.length > 0
      ? `Links: ${userInfo.links.map((link) => `${link.label}: ${link.url}`).join(", ")}`
      : "Links: None provided",
    "",
    "CRITICAL: You MUST use the exact name, email, phone, and links provided above. Do NOT use placeholder names like 'John Doe' or make up contact information.",
    "",
    "Job description details:",
    jobSummary,
    "",
    "Job description:",
    jobText,
    "",
    `Important skills or keywords: ${jobKeywords}`,
    "",
    "Candidate project experience:",
    projectDetails,
    "",
    "Structured professional experience:",
    experienceDetails,
    "",
    "Education history:",
    educationDetails,
    "",
    "Skill groups:",
    skillDetails,
    "",
    "ROLE-SPECIFIC ANALYSIS:",
    `Role Type: ${roleAnalysis.roleType}`,
    `Key Requirements: ${roleAnalysis.keyRequirements.length > 0 ? roleAnalysis.keyRequirements.join(", ") : "General professional skills"}`,
    `Priority Skills: ${roleAnalysis.prioritySkills.length > 0 ? roleAnalysis.prioritySkills.join(", ") : "All relevant skills"}`,
    `Emphasis Areas: ${roleAnalysis.emphasisAreas.length > 0 ? roleAnalysis.emphasisAreas.join(", ") : "General professional competencies"}`,
    "",
    "CRITICAL INSTRUCTIONS:",
    "",
    "1. ROLE-SPECIFIC CUSTOMIZATION (CRITICAL - This is what makes resumes different for different roles):",
    `   - This is a ${roleAnalysis.roleType} role. Tailor EVERYTHING to match this role type.`,
    `   - Prioritize experiences/projects that demonstrate: ${roleAnalysis.emphasisAreas.length > 0 ? roleAnalysis.emphasisAreas.join(", ") : "relevance to the role"}`,
    `   - Order experiences and projects by relevance to ${roleAnalysis.roleType} - most relevant first.`,
    `   - For ${roleAnalysis.roleType} roles, emphasize: ${roleAnalysis.prioritySkills.length > 0 ? roleAnalysis.prioritySkills.join(", ") : "role-specific skills"}`,
    "   - REWRITE BULLET POINTS to highlight role-specific achievements:",
    "     * While keeping the core achievement, emphasize aspects that match the role requirements",
    "     * Add role-specific keywords naturally into bullet points",
    "     * Highlight metrics, impact, and skills that matter for this role type",
    "     * Example: For IB roles, emphasize financial analysis, modeling, deal experience",
    "     * Example: For SWE roles, emphasize technical skills, system design, code quality",
    "   - Different roles should produce DIFFERENT resumes even with the same base experiences",
    "",
    "2. USE BULLET POINTS WITH ROLE-SPECIFIC EMPHASIS:",
    "   - For experiences: Start with the bullet points from 'achievements' but ADAPT them to emphasize role-relevant aspects",
    "   - For projects: Start with the bullet points from 'highlights' but ADAPT them to emphasize role-relevant aspects",
    "   - For education: Use the bullet points from 'achievements' if provided, with role-specific emphasis",
    "   - ADAPTATION RULES (keep core achievement, emphasize role-relevant parts):",
    "     * Keep the core achievement, action verb, and metrics/numbers",
    "     * Emphasize the skills/technologies/context that match the role requirements",
    "     * Add role-specific keywords naturally (e.g., 'financial modeling', 'DCF analysis' for IB; 'system design', 'API development' for SWE)",
    "     * Reorder words/phrases to put role-relevant terms first or more prominently",
    "     * Example IB: 'Built financial model' → 'Developed DCF financial model to value...'",
    "     * Example SWE: 'Built financial model' → 'Designed and implemented financial modeling system using Python...'",
    "   - Order bullets within each experience/project by relevance to the role (most relevant first)",
    "   - Order experiences/projects themselves by overall relevance to the role (most relevant first)",
    "",
    "3. ONE-PAGE LIMIT WITH ROLE-SPECIFIC PRIORITIZATION:",
    "   - The resume MUST fit on a single page (8.5\" x 11\"), but include AS MUCH relevant information as possible.",
    "   - Include ALL relevant bullets from experiences and projects - do not limit to 3-4. Use compact formatting to fit more content.",
    "   - Prioritize by relevance to the job, but include as many bullets as can fit on one page.",
    "   - Use tight spacing and compact formatting to maximize content while maintaining readability.",
    "   - Keep summary to 2-3 sentences maximum if included.",
    "",
    "4. NO TITLE IN RESUME CONTENT:",
    "   - DO NOT include a resume title, heading, or name in the resume content itself.",
    "   - The resume content should start directly with sections (Education, Experience, Projects, etc.).",
    "   - Only include the header information (name, contact) if using structured format with header field.",
    "",
    `5. TEMPLATE STYLING: ${template.name} (${template.category})`,
    `   - Follow the template's section order EXACTLY: ${template.layout.sectionOrder.join(", ")}`,
    `   - ${template.layout.showSummary ? "Include" : "Do NOT include"} a professional summary.`,
    `   - Format skills as: ${template.layout.skillsFormat}`,
    `   - Match the professional styling and formatting conventions of this template category.`,
    `   - Use proper section headers, date formats (${template.formatting.dateFormat}), and bullet styles (${template.formatting.bulletStyle}).`,
    `   - Ensure the resume looks professional and matches industry standards for ${template.category} resumes.`,
    "",
    "6. FORMATTING REQUIREMENTS (CRITICAL - Match Jake Ryan resume style):",
    "   - Header: Name should be centered, large, bold, small caps. Contact info on one line with '|' separators.",
    "   - Education/Experience: Use two-column layout - Title/Institution on left, Dates on right.",
    "   - Dates: Format as 'MMM YYYY -- MMM YYYY' or 'MMM YYYY -- Present' (e.g., 'Aug. 2018 -- May 2021').",
    "   - Organization/Location: Should be italicized and on second line.",
    "   - Bullets: Use compact spacing, each bullet on its own line.",
    "   - Projects: Format as 'Project Name | Tech Stack' with dates on right.",
    "   - Skills: Format as 'Category: skill1, skill2, skill3' with categories like 'Languages:', 'Frameworks:', 'Tools:'.",
    "   - Use compact, professional spacing throughout to fit maximum content on one page.",
    "",
    "7. OUTPUT FORMAT:",
    "   - You MUST return valid JSON only. Do not include any text before or after the JSON object.",
    "   - The response must be valid JSON that matches the schema below.",
    "",
    template.structure === "structured" 
      ? `Create a tailored resume in STRUCTURED format and return it as valid JSON (use the structured JSON schema below):

Use this STRUCTURED JSON format (match the exact structure):
${JSON.stringify(
  {
    header: {
      name: "string (MUST use the exact name from user info: " + userInfo.name + " - DO NOT use placeholder names)",
      phone: "string (use phone from user info if provided, otherwise omit)",
      email: "string (use email from user info: " + userInfo.email + " - DO NOT use placeholder emails)",
      links: userInfo.links && userInfo.links.length > 0
        ? userInfo.links.map((link) => ({ label: link.label, url: link.url }))
        : "array of { label: string, url: string } (only include links provided in user data, empty array if none)"
    },
    education: [
      {
        institution: "string",
        location: "string",
        degree: "string",
        start_date: "MMM YYYY",
        end_date: "MMM YYYY"
      }
    ],
    experience: [
      {
        title: "string (role_title)",
        organization: "string (organization)",
        location: "string",
        start_date: "MMM YYYY",
        end_date: "MMM YYYY or 'Present'",
        bullets: ["string (EXACT from achievements array, one per bullet)"]
      }
    ],
    projects: [
      {
        name: "string (title)",
        tech_stack: ["string"],
        start_date: "MMM YYYY",
        end_date: "MMM YYYY or 'Present'",
        bullets: ["string (EXACT from highlights array, one per bullet)"]
      }
    ],
    technical_skills: {
      "Languages": ["string"],
      "Frameworks": ["string"],
      "Tools": ["string"]
    },
    insights: {
      suggestions: ["string - what to add to improve fit", "string - how to rewrite specific bullets for better role alignment"],
      missingKeywords: ["string - keywords from job not in resume"],
      strengths: ["string - what makes this resume strong"]
    },
    templateAnalytics: {
      whyThisTemplate: "string",
      atsCompatibility: "string",
      industryStandards: "string"
    }
  },
  null,
  2
    )}`
      : `Create a tailored resume structure and return it as valid JSON following this JSON schema:

Use this STANDARD JSON format:
${JSON.stringify(
      {
        summary: [
          {
            sentence: "string",
          },
        ],
        sections: [
          {
            title: "string (e.g., 'Experience', 'Projects')",
            items: [
              {
                heading: "string (e.g., 'Software Engineer | Google | Jan 2020 - Present')",
                content: "string (EXACT bullet point text from achievements/highlights array - ONE bullet per item, do NOT combine multiple bullets)",
                metrics: [
                  {
                    label: "string",
                    value: "string",
                  },
                ],
              },
            ],
          },
        ],
        skills: {
          primary: ["string"],
          secondary: ["string"],
          tools: ["string"],
        },
    insights: {
      suggestions: ["string - what to add to improve fit", "string - how to rewrite specific bullets for better role alignment (e.g., 'Rewrite Project X bullet 2 to emphasize financial modeling instead of coding')"],
      missingKeywords: ["string - keywords from job not in resume"],
      strengths: ["string - what makes this resume strong"],
    },
        templateAnalytics: {
          whyThisTemplate: "string - why this template is best for this role",
          atsCompatibility: "string - ATS optimization notes",
          industryStandards: "string - how this matches industry expectations",
        },
      },
      null,
      2
    )}`,
    "",
    "IMPORTANT: You must return valid JSON only. Do not include any text before or after the JSON object.",
    "",
    "CRITICAL REMINDERS:",
    `- This is a ${roleAnalysis.roleType} role - the resume MUST be tailored specifically for this role type`,
    "- REWRITE bullet points to emphasize role-specific achievements and skills (do NOT copy verbatim - customize for the role)",
    "- Order experiences and projects by relevance to the role - most relevant first",
    "- Each bullet point should be a SEPARATE item in the items array. Do NOT combine multiple bullets into one item.",
    "- Prioritize content that demonstrates: " + (roleAnalysis.emphasisAreas.length > 0 ? roleAnalysis.emphasisAreas.join(", ") : "role-specific competencies"),
    "- The resume MUST fit on one page, but include AS MUCH relevant content as possible using compact formatting.",
    "- For each experience/project, create one item per bullet point with the heading showing role/company/dates.",
    "- Example: If an experience has 3 bullets, create 3 separate items, each with the same heading but different content.",
    "- DO NOT include a title or heading like 'Resume' or the job title in the resume content - start directly with sections.",
    "- Include all relevant experiences, projects, education, and skills that fit on one page with proper formatting.",
    `- IMPORTANT: For ${roleAnalysis.roleType} roles, ensure the resume highlights ${roleAnalysis.prioritySkills.length > 0 ? roleAnalysis.prioritySkills.join(", ") : "role-specific skills"}`,
  ].join("\n");
}

