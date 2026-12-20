import type { SVGProps } from "react";

export function IgloCodeIcon(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M33 21H18Q8 21 8 31V43Q8 53 18 53H46Q56 53 56 43V28M23 35V39M41 35V39M31 20V8"
        fill="none"
        stroke="currentColor"
        strokeWidth="8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="51" cy="12" r="5.75" fill="currentColor" />
    </svg>
  );
}
