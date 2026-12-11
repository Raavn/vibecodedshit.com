import { CURRENT_METHODOLOGY_VERSION, loadMethodology } from '../../health/src/methodology/load.js';
import { renderReport } from '../../health/src/report/render.js';
import type { RunFile } from '../../health/src/run/schema.js';

/** The app rejects a larger reportHtml (same 4 MiB cap as a quote request's report). */
export const MAX_REPORT_HTML_CHARS = 4_194_304;

function renderCurrent(run: RunFile): string {
  return renderReport(run, loadMethodology(CURRENT_METHODOLOGY_VERSION));
}

/**
 * The self-contained HTML report for a scan run, or undefined when it is empty or over the app's cap, so a
 * lead still posts without it instead of failing the whole upsert.
 */
export function leadReportHtml(run: RunFile, render: (run: RunFile) => string = renderCurrent): string | undefined {
  const html = render(run);
  return html.length > 0 && html.length <= MAX_REPORT_HTML_CHARS ? html : undefined;
}
