"use server";

import { getOpenAIClient } from "@/lib/openai/client";
import { createSupabaseServerClient } from "@/lib/supabase/server";
import { ResumeSchema } from "@/lib/resume/schema";
import { revalidatePath } from "next/cache";
import { z } from "zod";

const rewriteSchema = z.object({
  resumeId: z.string().uuid(),
  sectionType: z.enum(["experience", "projects", "education", "skills", "header"]),
  itemIndex: z.number().optional(), // For experience/projects/education items
  jobDescriptionId: z.string().uuid().optional(),
});

export type RewriteState =
  | { status: "error"; message: string }
  | { status: "success"; message: string; updatedContent: any };

export async function rewriteResumeSection(
  _prevState: RewriteState | null,
  formData: FormData
): Promise<RewriteState> {
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return { status: "error", message: "Unauthorized" };
  }

  const parsed = rewriteSchema.safeParse({
    resumeId: formData.get("resumeId"),
    sectionType: formData.get("sectionType"),
    itemIndex: formData.get("itemIndex") ? parseInt(formData.get("itemIndex") as string) : undefined,
    jobDescriptionId: formData.get("jobDescriptionId"),
  });

  if (!parsed.success) {
    return { status: "error", message: "Invalid request parameters" };
  }

  const { resumeId, sectionType, itemIndex, jobDescriptionId } = parsed.data;

  // Fetch resume
  const { data: resumeData, error: resumeError } = await supabase
    .from("resumes")
    .select("*, job_descriptions(job_text, role_title, company)")
    .eq("id", resumeId)
    .eq("user_id", user.id)
    .maybeSingle();

  if (resumeError || !resumeData) {
    return { status: "error", message: "Resume not found" };
  }

  const validation = ResumeSchema.safeParse(resumeData.structured_content);
  if (!validation.success) {
    return { status: "error", message: "Invalid resume data" };
  }

  const resume = validation.data;
  const isStructured = "header" in resume || "experience" in resume;

  if (!isStructured) {
    return { status: "error", message: "Only structured resume format is supported for rewriting" };
  }

  const structuredResume = resume as Extract<typeof resume, { header?: unknown }>;
  const jobDescription = (resumeData as any).job_descriptions;

  // Fetch job description if available
  let jobText = "";
  if (jobDescriptionId) {
    const { data: jobDesc } = await supabase
      .from("job_descriptions")
      .select("job_text, role_title, company")
      .eq("id", jobDescriptionId)
      .eq("user_id", user.id)
      .maybeSingle();
    
    if (jobDesc) {
      jobText = `${jobDesc.role_title || ""} ${jobDesc.company || ""} ${jobDesc.job_text || ""}`.trim();
    }
  } else if (jobDescription) {
    jobText = `${jobDescription.role_title || ""} ${jobDescription.company || ""} ${jobDescription.job_text || ""}`.trim();
  }

  const openai = getOpenAIClient();

  // Build rewrite prompt based on section type
  let rewritePrompt = "";
  let currentContent: any = null;
  let updatedContent: any = { ...structuredResume };

  if (sectionType === "experience" && structuredResume.experience) {
    if (itemIndex !== undefined && structuredResume.experience[itemIndex]) {
      currentContent = structuredResume.experience[itemIndex];
      rewritePrompt = `Rewrite this experience entry to better match the job description. Keep the core achievements and metrics, but emphasize aspects that align with the role requirements.

Job Description:
${jobText || "General professional role"}

Current Experience:
Title: ${currentContent.title}
Organization: ${currentContent.organization}
Location: ${currentContent.location || "N/A"}
Dates: ${currentContent.start_date || ""} -- ${currentContent.end_date || "Present"}
Bullets:
${currentContent.bullets.map((b: string, i: number) => `${i + 1}. ${b}`).join("\n")}

Rewrite the bullets to:
1. Keep the core achievement and metrics
2. Emphasize role-relevant skills and technologies
3. Add role-specific keywords naturally
4. Make it more compelling for this specific role

Return ONLY a JSON object with this structure:
{
  "title": "string (same or improved)",
  "organization": "string (same)",
  "location": "string (same)",
  "start_date": "string (same)",
  "end_date": "string (same)",
  "bullets": ["rewritten bullet 1", "rewritten bullet 2", ...]
}`;
    }
  } else if (sectionType === "projects" && structuredResume.projects) {
    if (itemIndex !== undefined && structuredResume.projects[itemIndex]) {
      currentContent = structuredResume.projects[itemIndex];
      rewritePrompt = `Rewrite this project entry to better match the job description. Keep the core achievements, but emphasize aspects that align with the role requirements.

Job Description:
${jobText || "General professional role"}

Current Project:
Name: ${currentContent.name}
Tech Stack: ${(currentContent.tech_stack || []).join(", ") || "N/A"}
Dates: ${currentContent.start_date || ""} -- ${currentContent.end_date || "Present"}
Bullets:
${currentContent.bullets.map((b: string, i: number) => `${i + 1}. ${b}`).join("\n")}

Rewrite the bullets to:
1. Keep the core achievement and metrics
2. Emphasize role-relevant technologies and skills
3. Add role-specific keywords naturally
4. Make it more compelling for this specific role

Return ONLY a JSON object with this structure:
{
  "name": "string (same or improved)",
  "tech_stack": ["string", ...],
  "start_date": "string (same)",
  "end_date": "string (same)",
  "bullets": ["rewritten bullet 1", "rewritten bullet 2", ...]
}`;
    }
  } else if (sectionType === "education" && structuredResume.education) {
    if (itemIndex !== undefined && structuredResume.education[itemIndex]) {
      currentContent = structuredResume.education[itemIndex];
      rewritePrompt = `Rewrite this education entry to better match the job description. Keep the core information, but emphasize relevant coursework, achievements, or aspects that align with the role.

Job Description:
${jobText || "General professional role"}

Current Education:
Institution: ${currentContent.institution}
Location: ${currentContent.location || "N/A"}
Degree: ${currentContent.degree}
Dates: ${currentContent.start_date || ""} -- ${currentContent.end_date || "Present"}

Rewrite to emphasize role-relevant aspects. Return ONLY a JSON object:
{
  "institution": "string (same)",
  "location": "string (same)",
  "degree": "string (same or enhanced with relevant details)",
  "start_date": "string (same)",
  "end_date": "string (same)"
}`;
    }
  }

  if (!rewritePrompt || !currentContent) {
    return { status: "error", message: "Invalid section or item index" };
  }

  try {
    const response = await openai.responses.create({
      model: "gpt-4o-mini",
      temperature: 0.3, // Slightly higher for more creative rewriting
      input: [
        {
          role: "user",
          content: [{ type: "input_text", text: rewritePrompt }],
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

    const rewritten = JSON.parse(text || "{}");

    // Update the resume content
    if (sectionType === "experience" && updatedContent.experience && itemIndex !== undefined) {
      updatedContent.experience[itemIndex] = rewritten;
    } else if (sectionType === "projects" && updatedContent.projects && itemIndex !== undefined) {
      updatedContent.projects[itemIndex] = rewritten;
    } else if (sectionType === "education" && updatedContent.education && itemIndex !== undefined) {
      updatedContent.education[itemIndex] = rewritten;
    }

    // Save updated resume
    const { error: updateError } = await supabase
      .from("resumes")
      .update({
        structured_content: updatedContent,
        updated_at: new Date().toISOString(),
      })
      .eq("id", resumeId)
      .eq("user_id", user.id);

    if (updateError) {
      return { status: "error", message: "Failed to update resume" };
    }

    revalidatePath(`/dashboard/resumes/${resumeId}`);

    return {
      status: "success",
      message: "Section rewritten successfully",
      updatedContent: rewritten,
    };
  } catch (error) {
    console.error("Rewrite failed:", error);
    return {
      status: "error",
      message: error instanceof Error ? error.message : "Failed to rewrite section",
    };
  }
}

