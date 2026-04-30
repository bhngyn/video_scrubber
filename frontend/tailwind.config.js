/** @type {import('tailwindcss').Config} */
export default {
  content: ["./index.html", "./src/**/*.{ts,tsx}"],
  theme: {
    extend: {
      colors: {
        // Page elevations — three tiers, dark NLE feel.
        page: "#0a0a0c",
        panel: "#141417",
        card: "#1c1c21",
        border: "#2a2a31",
        // Text
        ink: {
          primary: "#e6e6ec",
          secondary: "#9b9ba6",
          tertiary: "#5e5e6b",
        },
        // Accent — the playhead, active states. Use sparingly.
        accent: {
          DEFAULT: "#4cc9f0",
          dim: "#2f8aab",
        },
        // Marker palette (8 fixed categories).
        marker: {
          red: "#e5484d",
          orange: "#f76b15",
          amber: "#ffb224",
          green: "#46a758",
          cyan: "#4cc9f0",
          blue: "#3e63dd",
          violet: "#8e4ec6",
          pink: "#e93d82",
        },
        // Status semantics.
        status: {
          pending: "#5e5e6b",
          processing: "#3e63dd",
          ready: "#46a758",
          failed: "#e5484d",
        },
      },
      fontFamily: {
        sans: ["Inter", "system-ui", "sans-serif"],
        mono: ["JetBrains Mono", "ui-monospace", "SFMono-Regular", "Menlo", "monospace"],
      },
      fontSize: {
        // Compact scale — kept for the timeline. Outside the timeline, prefer
        // the `prose-*` aliases below for a more relaxed rhythm.
        xs: ["11px", { lineHeight: "14px" }],
        sm: ["12px", { lineHeight: "16px" }],
        base: ["14px", { lineHeight: "20px" }],
        lg: ["16px", { lineHeight: "22px" }],
        xl: ["18px", { lineHeight: "24px" }],
        "2xl": ["22px", { lineHeight: "28px" }],
        // Relaxed scale used in metadata pages, lists, and inspectors.
        "prose-xs": ["12px", { lineHeight: "18px", letterSpacing: "0.04em" }],
        "prose-sm": ["13px", { lineHeight: "20px" }],
        "prose-base": ["14px", { lineHeight: "22px" }],
        "prose-lg": ["18px", { lineHeight: "26px" }],
        "prose-xl": ["22px", { lineHeight: "30px", letterSpacing: "-0.01em" }],
      },
      transitionDuration: {
        fast: "120ms",
        DEFAULT: "180ms",
      },
      transitionTimingFunction: {
        DEFAULT: "cubic-bezier(0.2, 0, 0, 1)",
      },
    },
  },
  plugins: [
    function tabularNumerals({ addUtilities }) {
      addUtilities({
        ".font-tabular": {
          fontVariantNumeric: "tabular-nums",
          fontFeatureSettings: '"tnum", "ss01"',
        },
      });
    },
  ],
};
