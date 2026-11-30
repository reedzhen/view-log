import { useId } from 'react'
import { AppWindow, SlidersHorizontal } from '@phosphor-icons/react'
import type { IdeType } from '../../../shared/types'

interface IdeIconProps {
  ide: IdeType
  size?: number
  className?: string
}

interface JetBrainsBadgeSpec {
  idPrefix: string
  label: string
  fontSize: string
  letterSpacing: string
  y1: string
  y2: string
  stops: readonly [offset: string, color: string][]
}

const JETBRAINS_BADGES: Partial<Record<IdeType, JetBrainsBadgeSpec>> = {
  goland: {
    idPrefix: 'vl-gl',
    label: 'GO',
    fontSize: '8.2',
    letterSpacing: '-0.4',
    y1: '2',
    y2: '22',
    stops: [
      ['0%', '#087CFA'],
      ['52%', '#B74AF7'],
      ['100%', '#00D796']
    ]
  },
  idea: {
    idPrefix: 'vl-ij',
    label: 'IJ',
    fontSize: '8.5',
    letterSpacing: '-0.2',
    y1: '22',
    y2: '2',
    stops: [
      ['0%', '#FE315D'],
      ['50%', '#FF8914'],
      ['100%', '#087CFA']
    ]
  },
  pycharm: {
    idPrefix: 'vl-pc',
    label: 'PC',
    fontSize: '8.2',
    letterSpacing: '-0.3',
    y1: '2',
    y2: '22',
    stops: [
      ['0%', '#21D789'],
      ['100%', '#FCF84A']
    ]
  },
  phpstorm: {
    idPrefix: 'vl-ps',
    label: 'PS',
    fontSize: '8.2',
    letterSpacing: '-0.3',
    y1: '2',
    y2: '22',
    stops: [
      ['0%', '#B345F1'],
      ['52%', '#FE2857'],
      ['100%', '#765AF8']
    ]
  }
}

export function IdeIcon({ ide, size = 14, className = '' }: IdeIconProps): React.JSX.Element {
  const uid = useId().replace(/:/g, '')
  const baseClass = `shrink-0 ${className}`.trim()

  const jbSpec = JETBRAINS_BADGES[ide]
  if (jbSpec) {
    const gradId = `${jbSpec.idPrefix}-${uid}`
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-hidden="true"
        className={baseClass}
      >
        <defs>
          <linearGradient id={gradId} x1="2" y1={jbSpec.y1} x2="22" y2={jbSpec.y2} gradientUnits="userSpaceOnUse">
            {jbSpec.stops.map(([offset, color]) => (
              <stop key={offset} offset={offset} stopColor={color} />
            ))}
          </linearGradient>
        </defs>
        <rect x="1" y="1" width="22" height="22" rx="5" fill={`url(#${gradId})`} />
        <rect x="4" y="4" width="16" height="16" rx="2.5" fill="#111113" />
        <text
          x="12"
          y="13.8"
          textAnchor="middle"
          fill="#FFFFFF"
          fontFamily="system-ui, -apple-system, sans-serif"
          fontSize={jbSpec.fontSize}
          fontWeight="800"
          letterSpacing={jbSpec.letterSpacing}
        >
          {jbSpec.label}
        </text>
        <rect x="6.2" y="16.4" width="5.5" height="1.5" rx="0.5" fill="#FFFFFF" />
      </svg>
    )
  }

  switch (ide) {
    case 'cursor':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={baseClass}
        >
          <path
            d="M12 2L21 7.2V16.8L12 22L3 16.8V7.2L12 2Z"
            fill="#1E1E22"
            stroke="#52525B"
            strokeWidth="1"
          />
          <path d="M12 2L21 7.2L12 12.2L3 7.2L12 2Z" fill="#F4F4F5" />
          <path d="M12 12.2L21 7.2V16.8L12 22V12.2Z" fill="#A1A1AA" />
          <path d="M12 12.2L3 7.2V16.8L12 22V12.2Z" fill="#52525B" />
          <path d="M12 6.8L16.8 9.6L12 12.4L7.2 9.6L12 6.8Z" fill="#FFFFFF" />
        </svg>
      )

    case 'vscode':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={baseClass}
        >
          <path
            d="M17.6 2.5L21.5 4.4V19.6L17.6 21.5L9.2 13.7L4.8 17.1L2.5 15.8V8.2L4.8 6.9L9.2 10.3L17.6 2.5Z"
            fill="#007ACC"
          />
          <path d="M17.6 2.5L21.5 4.4V19.6L17.6 21.5V2.5Z" fill="#1F9CF0" />
          <path d="M17.6 7.4L11.7 12L17.6 16.6V7.4Z" fill="#0A5A96" />
          <path d="M4.8 9.5L7.5 12L4.8 14.5V9.5Z" fill="#0A4575" />
        </svg>
      )

    case 'zed':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={baseClass}
        >
          <rect x="1.5" y="1.5" width="21" height="21" rx="5" fill="#0B57D0" />
          <path
            d="M6.5 7.2H17.5L9.8 16.8H17.5"
            stroke="#FFFFFF"
            strokeWidth="2.4"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d="M6.5 16.8H9.8" stroke="#93C5FD" strokeWidth="2.4" strokeLinecap="round" />
        </svg>
      )

    case 'system':
      return <AppWindow size={size} className={baseClass} />

    case 'custom':
    default:
      return <SlidersHorizontal size={size} className={baseClass} />
  }
}
