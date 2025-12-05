"use client";

import { useState } from "react";

type OverleafButtonProps = {
  resumeId: string;
  latexSource?: string;
  filename?: string;
};

export function OverleafButton({ resumeId, latexSource, filename }: OverleafButtonProps) {
  const [isOpening, setIsOpening] = useState(false);

  const handleOpenInOverleaf = async () => {
    setIsOpening(true);
    
    try {
      // Use the import route which will handle file download and Overleaf opening
      window.open(`/dashboard/resumes/${resumeId}/overleaf-import`, "_blank");
      // Reset after a short delay
      setTimeout(() => setIsOpening(false), 2000);
    } catch (error) {
      console.error("Failed to open Overleaf:", error);
      setIsOpening(false);
    }
  };

  return (
    <button
      onClick={handleOpenInOverleaf}
      disabled={isOpening}
      className="inline-flex items-center rounded-lg border border-blue-200 bg-white px-4 py-2 text-sm font-medium text-blue-700 transition-all duration-200 hover:bg-blue-50 disabled:opacity-50 disabled:cursor-not-allowed"
    >
      {isOpening ? (
        <>
          <svg className="animate-spin -ml-1 mr-2 h-4 w-4 text-blue-700" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
          </svg>
          Opening...
        </>
      ) : (
        <>
          <svg className="mr-2 h-4 w-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
            <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14" />
          </svg>
          Open in Overleaf
        </>
      )}
    </button>
  );
}

