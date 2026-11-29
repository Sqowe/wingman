/**
 * A stylesheet imported as text — `import css from './loader.css?inline'`.
 *
 * The loader adds its stylesheet as a `blob:` URL (the page's security
 * policy allows nothing inline), so it needs the text, not a file. Vite
 * provides it; this tells TypeScript what it is.
 */
declare module '*.css?inline' {
  const css: string;
  export default css;
}
