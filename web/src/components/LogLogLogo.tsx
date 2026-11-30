interface LogLogLogoProps {
  size?: number;
}

/**
 * Two training curves on a full-bleed tile. Kept deliberately simple (no border, no fine
 * detail) so the same mark stays legible from the 16px browser tab up to the sidebar; the
 * tab icon in index.html / report_template.html is this exact SVG.
 */
export function LogLogLogo({ size = 24 }: LogLogLogoProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      xmlns="http://www.w3.org/2000/svg"
      style={{ flexShrink: 0, display: "block" }}
      aria-hidden="true"
    >
      <rect width="64" height="64" rx="14" fill="#1c2433" />
      <path d="M8 15 Q28 21 56 31" fill="none" stroke="#f0b429" stroke-width="8" stroke-linecap="round" />
      <path d="M8 24 Q28 38 56 52" fill="none" stroke="#58a6ff" stroke-width="8.5" stroke-linecap="round" />
    </svg>
  );
}
