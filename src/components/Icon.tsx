export type IconName =
  | 'clipboard'
  | 'history'
  | 'image'
  | 'pin'
  | 'search'
  | 'settings'
  | 'text'
  | 'arrow-left'
  | 'pause'
  | 'play'
  | 'close';

interface IconProps {
  name: IconName;
  size?: number;
}

function Icon({ name, size = 18 }: IconProps) {
  return (
    <svg
      aria-hidden="true"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {name === 'clipboard' && (
        <>
          <rect x="5" y="4" width="14" height="17" rx="2" />
          <path d="M9 4V3h6v1M9 9h6M9 13h6M9 17h3" />
        </>
      )}
      {name === 'history' && (
        <>
          <circle cx="12" cy="12" r="9" />
          <path d="M12 7v5l3 2M4 5v4h4" />
        </>
      )}
      {name === 'image' && (
        <>
          <rect x="3" y="4" width="18" height="16" rx="2" />
          <circle cx="8.5" cy="9" r="1.5" />
          <path d="m21 15-5-5L5 20" />
        </>
      )}
      {name === 'pin' && (
        <path d="m16 3 5 5-4 1-3 4 2 2-1 1-4-4-5 7-1-1 7-5-4-4 1-1 2 2 4-3z" />
      )}
      {name === 'search' && (
        <>
          <circle cx="10.8" cy="10.8" r="6.8" />
          <path d="m16 16 4.5 4.5" />
        </>
      )}
      {name === 'settings' && (
        <>
          <circle cx="12" cy="12" r="3" />
          <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1-1.7 2.9-.2-.1a1.7 1.7 0 0 0-1.9.1 1.7 1.7 0 0 0-.8 1.5v.2h-3.4v-.2a1.7 1.7 0 0 0-1.2-1.6 1.7 1.7 0 0 0-1.8.3l-.2.1-2.4-2.4.1-.2a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.6-1.2h-.2v-3.4h.2a1.7 1.7 0 0 0 1.6-1.2 1.7 1.7 0 0 0-.3-1.8l-.1-.2 2.4-2.4.2.1a1.7 1.7 0 0 0 1.8.3 1.7 1.7 0 0 0 1.2-1.6v-.2h3.4v.2a1.7 1.7 0 0 0 1.2 1.6 1.7 1.7 0 0 0 1.8-.3l.2-.1 2.4 2.4-.1.2a1.7 1.7 0 0 0-.3 1.8 1.7 1.7 0 0 0 1.6 1.2h.2v3.4h-.2a1.7 1.7 0 0 0-1.6 1.2z" />
        </>
      )}
      {name === 'text' && (
        <>
          <path d="M5 5h14M12 5v14M8 19h8" />
        </>
      )}
      {name === 'arrow-left' && <path d="m14 18-6-6 6-6M8 12h12" />}
      {name === 'pause' && <path d="M9 5v14M15 5v14" />}
      {name === 'play' && <path d="m8 5 12 7-12 7z" />}
      {name === 'close' && <path d="m6 6 12 12M18 6 6 18" />}
    </svg>
  );
}

export default Icon;
