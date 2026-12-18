import type { SVGProps } from "react";

export function T3Wordmark(props: SVGProps<SVGSVGElement>) {
  return (
    <svg {...props} viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg">
      <path
        d="M32 6a24 24 0 1 0 0 48 24 24 0 0 0 0-48Zm0 10a14 14 0 1 1 0 28 14 14 0 0 1 0-28Zm4 20 22 22-7 7-22-22Z"
        fill="currentColor"
        fillRule="evenodd"
      />
    </svg>
  );
}
