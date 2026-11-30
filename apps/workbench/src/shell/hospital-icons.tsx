// Spec 057: outline icons of the hospital shell, drawn like components/icons.tsx (inline SVG, no icon dependency).
import type { SVGProps } from 'react';

type P = SVGProps<SVGSVGElement> & { size?: number };
const base = ({ size = 16, ...rest }: P) => ({ width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true, ...rest });

export const IconBell = (p: P) => (
  <svg {...base(p)}><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15z" /><path d="M10 20.5a2 2 0 0 0 4 0" /></svg>
);
export const IconPatients = (p: P) => (
  <svg {...base(p)}><circle cx="9" cy="8.5" r="3.2" /><path d="M3.5 19a5.5 5.5 0 0 1 11 0" /><path d="M16 5.5a3 3 0 0 1 0 6M17.5 14.5A5 5 0 0 1 20.5 19" /></svg>
);
export const IconStar = (p: P) => (
  <svg {...base(p)}><path d="m12 4 2.4 5 5.4.6-4 3.7 1.1 5.3L12 16l-4.9 2.6 1.1-5.3-4-3.7 5.4-.6z" /></svg>
);
export const IconLibrary = (p: P) => (
  <svg {...base(p)}><path d="M4.5 5.5A1.5 1.5 0 0 1 6 4h4.5v16H6a1.5 1.5 0 0 1-1.5-1.5z" /><path d="M10.5 4H18a1.5 1.5 0 0 1 1.5 1.5v13A1.5 1.5 0 0 1 18 20h-7.5" /><path d="M13.5 8.5h3M13.5 12h3" /></svg>
);
export const IconHistory = (p: P) => (
  <svg {...base(p)}><path d="M4 12a8 8 0 1 0 2.3-5.6" /><path d="M4 4.5V8h3.5" /><path d="M12 8v4.5l3 2" /></svg>
);
export const IconBuilding = (p: P) => (
  <svg {...base(p)}><path d="M5 20V6.5A1.5 1.5 0 0 1 6.5 5h7A1.5 1.5 0 0 1 15 6.5V20" /><path d="M15 10h3a1.5 1.5 0 0 1 1.5 1.5V20M3.5 20h17" /><path d="M8.5 8.5h3M8.5 12h3M8.5 15.5h3" /></svg>
);
