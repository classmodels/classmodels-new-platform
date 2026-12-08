/**
 * Class Models — premium look (referentie huidige site; aanpasbaar via thema-API later)
 */
export const cmDesign = {
  colors: {
    ink: '#14171c',
    burgundy: '#2f6fb4',
    burgundyDeep: '#255a94',
    muted: '#5f6776',
    /** Neutrale rand / vlakken (zelfde waarden als Elyra Assistent). */
    line: '#e2e5ea',
    panel: '#f7f8fa',
    white: '#ffffff',
    success: '#15934a',
    danger: '#b42318',
  },
  font: {
    serif: "Georgia, 'Times New Roman', serif",
    sans: "system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif",
  },
  radius: {
    sm: '6px',
    md: '10px',
    lg: '14px',
  },
} as const;
