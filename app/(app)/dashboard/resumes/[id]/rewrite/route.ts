import { rewriteResumeSection } from "./actions";
import { NextRequest } from "next/server";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const formData = await request.formData();
  formData.append("resumeId", id);

  const result = await rewriteResumeSection(null, formData);
  
  return Response.json(result);
}

