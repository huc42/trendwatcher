/** Query-param routes so the app also works as a static export (GitHub Pages). */
export const researchHref = (id: string) => `/research?id=${encodeURIComponent(id)}`;
export const hrtechExampleId = "example-hrtech-europe";
export const hrtechExampleHref = researchHref(hrtechExampleId);
export const reviseHref = (id: string) => `/new?from=${encodeURIComponent(id)}`;
export const trendHref = (id: string, trendId: string, hash = "") =>
  `/research/trend?id=${encodeURIComponent(id)}&trend=${encodeURIComponent(trendId)}${hash}`;
