import { describe, expect, it } from 'vitest';
import type { RunFile } from '../../health/src/run/schema.js';
import { leadReportHtml, MAX_REPORT_HTML_CHARS } from './report.js';

const run = {} as RunFile;

describe('leadReportHtml', () => {
  it('returns the rendered html', () => {
    expect(leadReportHtml(run, () => '<html></html>')).toBe('<html></html>');
  });
  it('drops an empty report', () => {
    expect(leadReportHtml(run, () => '')).toBeUndefined();
  });
  it('drops a report over the app cap', () => {
    expect(leadReportHtml(run, () => 'x'.repeat(MAX_REPORT_HTML_CHARS + 1))).toBeUndefined();
    expect(leadReportHtml(run, () => 'x'.repeat(MAX_REPORT_HTML_CHARS))).toHaveLength(MAX_REPORT_HTML_CHARS);
  });
});
