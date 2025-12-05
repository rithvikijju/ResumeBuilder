import { createSupabaseServerClient } from "@/lib/supabase/server";
import { ResumeSchema } from "@/lib/resume/schema";
import { loadLatexTemplate, fillLatexTemplate } from "@/lib/resume/latex-templates";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const supabase = await createSupabaseServerClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();

  if (!user) {
    return new Response("Unauthorized", { status: 401 });
  }

  const { data, error } = await supabase
    .from("resumes")
    .select("*")
    .eq("id", id)
    .eq("user_id", user.id)
    .maybeSingle();

  if (error || !data) {
    return new Response("Resume not found", { status: 404 });
  }

  const validation = ResumeSchema.safeParse(data.structured_content);
  if (!validation.success) {
    return new Response("Invalid resume data", { status: 400 });
  }

  const resume = validation.data;
  const templateId = (data as any).template_id || "cs";

  // Check if resume is structured format
  const isStructured = "header" in resume || "experience" in resume || "education" in resume;

  if (!isStructured) {
    return new Response("Only structured resume format is supported", { status: 400 });
  }

  const structuredResume = resume as Extract<typeof resume, { header?: unknown }>;

  // Generate LaTeX from template
  let latex: string;
  try {
    const templateContent = loadLatexTemplate(templateId);
    latex = fillLatexTemplate(templateContent, {
      header: structuredResume.header as any,
      education: structuredResume.education as any,
      experience: structuredResume.experience as any,
      projects: structuredResume.projects as any,
      technical_skills: structuredResume.technical_skills as any,
    });
  } catch (error) {
    console.error("Failed to load/fill LaTeX template:", error);
    return new Response("Failed to generate LaTeX template", { status: 500 });
  }

  // Return HTML page that auto-submits to Overleaf
  // Overleaf accepts file uploads via their import feature
  const filename = `${(data.title || "resume").replace(/[^a-z0-9]/gi, "_")}.tex`;
  
  // Create a data URI for the LaTeX content
  const latexDataUri = `data:text/plain;base64,${Buffer.from(latex).toString("base64")}`;

  const html = `<!DOCTYPE html>
<html>
<head>
  <title>Opening in Overleaf...</title>
  <meta http-equiv="refresh" content="0;url=https://www.overleaf.com/project">
</head>
<body>
  <script>
    // Create a blob from the LaTeX content
    const latexContent = ${JSON.stringify(latex)};
    const blob = new Blob([latexContent], { type: 'text/plain' });
    const url = URL.createObjectURL(blob);
    
    // Try to open Overleaf with file
    // Note: Overleaf doesn't support direct file import via URL, so we'll:
    // 1. Download the file automatically
    // 2. Open Overleaf
    // 3. Show instructions
    
    const link = document.createElement('a');
    link.href = url;
    link.download = ${JSON.stringify(filename)};
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    
    // Open Overleaf
    window.open('https://www.overleaf.com/project', '_blank');
    
    // Show instructions
    setTimeout(() => {
      alert('LaTeX file downloaded!\\n\\n1. A new Overleaf tab has opened\\n2. Click "New Project" → "Upload Project"\\n3. Select the downloaded .tex file\\n4. Click "Recompile" to generate the PDF');
    }, 500);
  </script>
  <p>Opening Overleaf...</p>
  <p>If the file doesn't download automatically, <a href="${latexDataUri}" download="${filename}">click here</a>.</p>
</body>
</html>`;

  return new Response(html, {
    headers: {
      "Content-Type": "text/html",
    },
  });
}

