import { useId } from 'react'

export function AppLogo({ size = 20 }: { size?: number }): React.JSX.Element {
  const gradId = useId()
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 32 32"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      className="shrink-0"
      aria-label="ViewLog"
    >
      <defs>
        <linearGradient id={gradId} x1="2" y1="2" x2="30" y2="30" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#192030" />
          <stop offset="100%" stopColor="#0E121B" />
        </linearGradient>
      </defs>
      <rect
        x="1.25"
        y="1.25"
        width="29.5"
        height="29.5"
        rx="8"
        fill={`url(#${gradId})`}
        stroke="#334155"
        strokeOpacity="0.72"
        strokeWidth="1.2"
      />
      <rect x="6.4" y="8" width="3.6" height="3.2" rx="0.9" fill="#F43F5E" />
      <rect x="11.6" y="8" width="14" height="3.2" rx="0.9" fill="#E2E8F0" />
      <rect x="6.4" y="14.4" width="3.6" height="3.2" rx="0.9" fill="#F59E0B" />
      <rect x="11.6" y="14.4" width="11" height="3.2" rx="0.9" fill="#94A3B8" />
      <rect x="6.4" y="20.8" width="3.6" height="3.2" rx="0.9" fill="#3B82F6" />
      <rect x="11.6" y="20.8" width="13" height="3.2" rx="0.9" fill="#60A5FA" />
    </svg>
  )
}
