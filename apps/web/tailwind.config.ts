import type { Config } from 'tailwindcss';
import { cmDesign } from '@cm/shared';

/** Kleur uit src/app/kleuren.css, zodat de backsite licht of donker kan zijn. */
const kleur = (naam: string) => `rgb(var(--${naam}) / <alpha-value>)`;

const config: Config = {
  content: ['./src/**/*.{js,ts,jsx,tsx,mdx}'],
  theme: {
    extend: {
      colors: {
        ink: cmDesign.colors.ink,
        burgundy: cmDesign.colors.burgundy,
        burgundyDeep: cmDesign.colors.burgundyDeep,
        muted: cmDesign.colors.muted,
        line: cmDesign.colors.line,
        panel: cmDesign.colors.panel,
        success: cmDesign.colors.success,
        danger: cmDesign.colors.danger,
      },
      backgroundColor: {
        white: kleur('bg-white'),
        panel: kleur('bg-panel'),
        ink: kleur('bg-ink'),
        burgundy: kleur('bg-burgundy'),
        burgundyDeep: kleur('bg-burgundyDeep'),
        zinc: { 50: kleur('bg-zinc-50'), 100: kleur('bg-zinc-100'), 200: kleur('bg-zinc-200'), 300: kleur('bg-zinc-300'), 800: kleur('bg-zinc-800'), 900: kleur('bg-zinc-900'), 950: kleur('bg-zinc-950') },
        red: { 50: kleur('bg-red-50'), 100: kleur('bg-red-100'), 200: kleur('bg-red-200') },
        amber: { 50: kleur('bg-amber-50'), 100: kleur('bg-amber-100'), 200: kleur('bg-amber-200') },
        emerald: { 50: kleur('bg-emerald-50'), 100: kleur('bg-emerald-100'), 200: kleur('bg-emerald-200') },
        sky: { 50: kleur('bg-sky-50'), 100: kleur('bg-sky-100'), 200: kleur('bg-sky-200') },
        lime: { 50: kleur('bg-lime-50'), 100: kleur('bg-lime-100'), 200: kleur('bg-lime-200') },
        green: { 50: kleur('bg-green-50'), 100: kleur('bg-green-100'), 200: kleur('bg-green-200') },
      },
      textColor: {
        ink: kleur('tx-ink'),
        muted: kleur('tx-muted'),
        burgundy: kleur('tx-burgundy'),
        burgundyDeep: kleur('tx-burgundyDeep'),
        black: kleur('tx-black'),
        success: kleur('tx-success'),
        danger: kleur('tx-danger'),
        zinc: { 500: kleur('tx-zinc-500'), 600: kleur('tx-zinc-600'), 700: kleur('tx-zinc-700'), 800: kleur('tx-zinc-800'), 900: kleur('tx-zinc-900'), 950: kleur('tx-zinc-950') },
        red: { 600: kleur('tx-red-600'), 700: kleur('tx-red-700'), 800: kleur('tx-red-800'), 900: kleur('tx-red-900'), 950: kleur('tx-red-950') },
        amber: { 600: kleur('tx-amber-600'), 700: kleur('tx-amber-700'), 800: kleur('tx-amber-800'), 900: kleur('tx-amber-900'), 950: kleur('tx-amber-950') },
        emerald: { 600: kleur('tx-emerald-600'), 700: kleur('tx-emerald-700'), 800: kleur('tx-emerald-800'), 900: kleur('tx-emerald-900'), 950: kleur('tx-emerald-950') },
        sky: { 600: kleur('tx-sky-600'), 700: kleur('tx-sky-700'), 800: kleur('tx-sky-800'), 900: kleur('tx-sky-900'), 950: kleur('tx-sky-950') },
        lime: { 600: kleur('tx-lime-600'), 700: kleur('tx-lime-700'), 800: kleur('tx-lime-800'), 900: kleur('tx-lime-900'), 950: kleur('tx-lime-950') },
        green: { 600: kleur('tx-green-600'), 700: kleur('tx-green-700'), 800: kleur('tx-green-800'), 900: kleur('tx-green-900'), 950: kleur('tx-green-950') },
      },
      borderColor: {
        line: kleur('bd-line'),
        ink: kleur('bd-ink'),
        burgundy: kleur('bd-burgundy'),
        zinc: { 100: kleur('bd-zinc-100'), 200: kleur('bd-zinc-200'), 300: kleur('bd-zinc-300'), 400: kleur('bd-zinc-400'), 800: kleur('bd-zinc-800'), 900: kleur('bd-zinc-900') },
        red: { 200: kleur('bd-red-200'), 300: kleur('bd-red-300') },
        amber: { 200: kleur('bd-amber-200'), 300: kleur('bd-amber-300') },
        emerald: { 200: kleur('bd-emerald-200'), 300: kleur('bd-emerald-300') },
        sky: { 200: kleur('bd-sky-200'), 300: kleur('bd-sky-300') },
        lime: { 200: kleur('bd-lime-200'), 300: kleur('bd-lime-300') },
        green: { 200: kleur('bd-green-200'), 300: kleur('bd-green-300') },
      },
      fontFamily: {
        serif: [cmDesign.font.serif],
        sans: [cmDesign.font.sans],
      },
      borderRadius: {
        cm: cmDesign.radius.md,
      },
      maxWidth: {
        /** Site-breedte: header + hoofdcontent (~1200px). */
        page: '1200px',
      },
    },
  },
  plugins: [],
};

export default config;
