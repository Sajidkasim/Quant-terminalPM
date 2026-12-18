type IconProps = { size?: number; className?: string }

export function IconGrid({ size = 15, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <rect x="2" y="2" width="5" height="5" stroke="currentColor" strokeWidth="1.4" />
      <rect x="9" y="2" width="5" height="5" stroke="currentColor" strokeWidth="1.4" />
      <rect x="2" y="9" width="5" height="5" stroke="currentColor" strokeWidth="1.4" />
      <rect x="9" y="9" width="5" height="5" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  )
}

export function IconVault({ size = 15, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <rect x="1.75" y="3" width="12.5" height="10" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <path d="M1.75 6.5H14.25" stroke="currentColor" strokeWidth="1.4" />
      <path d="M4.5 9.75H7.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="square" />
    </svg>
  )
}

export function IconCpu({ size = 15, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <rect x="4" y="4" width="8" height="8" stroke="currentColor" strokeWidth="1.4" />
      <path d="M6.25 1.5V4M9.75 1.5V4M6.25 12V14.5M9.75 12V14.5M1.5 6.25H4M1.5 9.75H4M12 6.25H14.5M12 9.75H14.5" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}

export function IconLayers({ size = 15, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <path d="M8 2L14 5.5L8 9L2 5.5L8 2Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="miter" />
      <path d="M2 8.5L8 12L14 8.5" stroke="currentColor" strokeWidth="1.4" />
      <path d="M2 11.25L8 14.5L14 11.25" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  )
}

export function IconDatabase({ size = 15, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <ellipse cx="8" cy="3.75" rx="5.5" ry="2" stroke="currentColor" strokeWidth="1.4" />
      <path d="M2.5 3.75V12.25C2.5 13.35 4.96 14.25 8 14.25C11.04 14.25 13.5 13.35 13.5 12.25V3.75" stroke="currentColor" strokeWidth="1.4" />
      <path d="M2.5 8C2.5 9.1 4.96 10 8 10C11.04 10 13.5 9.1 13.5 8" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  )
}

export function IconTerminal({ size = 15, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <rect x="1.75" y="2.5" width="12.5" height="11" rx="1" stroke="currentColor" strokeWidth="1.4" />
      <path d="M4.5 6L7 8L4.5 10" stroke="currentColor" strokeWidth="1.4" strokeLinecap="square" />
      <path d="M8.5 10H11.5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="square" />
    </svg>
  )
}

export function IconPlus({ size = 14, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <path d="M8 3V13M3 8H13" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" />
    </svg>
  )
}

export function IconSearch({ size = 15, className }: IconProps) {
  return <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
    <circle cx="7" cy="7" r="4.25" stroke="currentColor" strokeWidth="1.4" />
    <path d="m10 10 3.25 3.25" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
  </svg>
}

export function IconUnplug({ size = 14, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <path d="M12.5 3.5L9.75 6.25M3.5 12.5L6.25 9.75" stroke="currentColor" strokeWidth="1.5" />
      <path d="M5.5 5.5L10.5 10.5" stroke="currentColor" strokeWidth="1.5" />
      <path d="M7.5 3.5L12.5 8.5M3.5 7.5L8.5 12.5" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  )
}

export function IconShieldAlert({ size = 14, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <path d="M8 1.75L13.5 4V8.25C13.5 11.4 11.15 13.65 8 14.5C4.85 13.65 2.5 11.4 2.5 8.25V4L8 1.75Z" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 5.25V8.5M8 10.75H8.01" stroke="currentColor" strokeWidth="1.6" strokeLinecap="square" />
    </svg>
  )
}

export function IconRefresh({ size = 14, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <path d="M13 8A5 5 0 1 1 11.5 4.5" stroke="currentColor" strokeWidth="1.4" />
      <path d="M11.5 2V5H8.5" stroke="currentColor" strokeWidth="1.4" />
    </svg>
  )
}

export function IconClose({ size = 14, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <path d="M4 4L12 12M12 4L4 12" stroke="currentColor" strokeWidth="1.5" strokeLinecap="square" />
    </svg>
  )
}

export function IconSun({ size = 15, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <circle cx="8" cy="8" r="3" stroke="currentColor" strokeWidth="1.4" />
      <path d="M8 1.5V3M8 13V14.5M1.5 8H3M13 8H14.5M3.4 3.4L4.5 4.5M11.5 11.5L12.6 12.6M12.6 3.4L11.5 4.5M4.5 11.5L3.4 12.6" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
    </svg>
  )
}

export function IconMoon({ size = 15, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <path d="M13.2 9.8A5.5 5.5 0 1 1 6.2 2.8a4.3 4.3 0 0 0 7 7Z" stroke="currentColor" strokeWidth="1.4" strokeLinejoin="round" />
    </svg>
  )
}

export function IconChart({ size = 15, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <path d="M2 13.5H14" stroke="currentColor" strokeWidth="1.4" strokeLinecap="square" />
      <path d="M3 10.5L6.25 7.25L9 9.5L13.25 4.25" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M10.75 4.25H13.25V6.75" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  )
}

export function IconPortfolio({ size = 15, className }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" className={className} aria-hidden="true">
      <circle cx="4" cy="4" r="2" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="12" cy="4" r="2" stroke="currentColor" strokeWidth="1.4" />
      <circle cx="8" cy="12" r="2" stroke="currentColor" strokeWidth="1.4" />
      <path d="M5.7 5.1L7.1 10.2M10.3 5.1L8.9 10.2M6 4H10" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}
