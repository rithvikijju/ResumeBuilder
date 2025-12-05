"use client";

import { useState, useTransition } from "react";
import { rewriteResumeSection } from "@/app/(app)/dashboard/resumes/[id]/rewrite/actions";

// Dynamic import helper since the path includes [id]
async function getRewriteAction(resumeId: string) {
  // Import the action dynamically - we'll need to restructure this
  // For now, we'll use a route handler approach
  return null;
}

type RewriteButtonProps = {
  resumeId: string;
  sectionType: "experience" | "projects" | "education";
  itemIndex: number;
  jobDescriptionId?: string;
};

export function RewriteButton({ resumeId, sectionType, itemIndex, jobDescriptionId }: RewriteButtonProps) {
  const [isPending, startTransition] = useTransition();
  const [message, setMessage] = useState<string | null>(null);

  const handleRewrite = () => {
    setMessage(null);
    startTransition(async () => {
      const formData = new FormData();
      formData.append("resumeId", resumeId);
      formData.append("sectionType", sectionType);
      formData.append("itemIndex", itemIndex.toString());
      if (jobDescriptionId) {
        formData.append("jobDescriptionId", jobDescriptionId);
      }

      const result = await rewriteResumeSection(null, formData);
      
      if (result.status === "success") {
        setMessage("✓ Rewritten successfully!");
        // Reload the page to show updated content
        setTimeout(() => {
          window.location.reload();
        }, 1000);
      } else {
        setMessage(`Error: ${result.message}`);
      }
    });
  };

  return (
    <div className="relative inline-block">
      <button
        onClick={handleRewrite}
        disabled={isPending}
        className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-medium text-blue-600 hover:bg-blue-50 disabled:opacity-50 disabled:cursor-not-allowed transition-colors"
        title="Rewrite this section with AI to better match the job description"
      >
        {isPending ? (
          <>
            <svg className="animate-spin h-3 w-3" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
              <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
              <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
            </svg>
            Rewriting...
          </>
        ) : (
          <>
            <svg className="h-3 w-3" fill="none" stroke="currentColor" viewBox="0 0 24 24">
              <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M11 5H6a2 2 0 00-2 2v11a2 2 0 002 2h11a2 2 0 002-2v-5m-1.414-9.414a2 2 0 112.828 2.828L11.828 15H9v-2.828l8.586-8.586z" />
            </svg>
            Rewrite
          </>
        )}
      </button>
      {message && (
        <div className={`absolute top-full left-0 mt-1 text-xs whitespace-nowrap ${
          message.startsWith("✓") ? "text-green-600" : "text-red-600"
        }`}>
          {message}
        </div>
      )}
    </div>
  );
}

