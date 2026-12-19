import type { ApprovedRequest } from '../request.js';

export interface PromptInput {
  template: string;
  request: ApprovedRequest;
  branch: string;
  baseRef: string;
  /** Where the agent writes STATUS and REPORT.md: never the repository. */
  contractDir: string;
  statusFile: string;
  reportFile: string;
  /** Absolute paths of the attachments copied into the run directory. */
  attachments: readonly string[];
}

const PLACEHOLDER = /\{\{([A-Z_]+)\}\}/g;

/** Keeps request text from opening or closing the data block it is wrapped in, in any spelling. */
export function neutralizeDelimiters(text: string): string {
  return text.replace(/<(?=\s*\/?\s*solicitacao)/gi, '‹');
}

export function formatRequest(request: ApprovedRequest): string {
  return neutralizeDelimiters(
    [
      `ID: ${request.id}`,
      `Título: ${request.title}`,
      `Solicitante: ${request.requestedBy}`,
      `Aprovado por: ${request.approval.approvedBy} em ${request.approval.approvedAt}`,
      '',
      request.description,
    ].join('\n'),
  );
}

/**
 * Fills the playbook. Values are inserted in a single pass, so placeholder-like
 * text inside the request is never expanded, and an unknown placeholder fails loudly.
 */
export function buildPrompt(input: PromptInput): string {
  const values: Record<string, string> = {
    BRANCH: input.branch,
    BASE_REF: input.baseRef,
    REQUEST: formatRequest(input.request),
    ATTACHMENTS: listAttachments(input.attachments),
    CONTRACT_DIR: input.contractDir,
    STATUS_FILE: input.statusFile,
    REPORT_FILE: input.reportFile,
  };

  return fill(input.template, values);
}

function fill(template: string, values: Record<string, string>): string {
  return template.replace(PLACEHOLDER, (match, key: string) => {
    const value = values[key];
    if (value === undefined) throw new Error(`unknown placeholder ${match} in playbook`);
    return value;
  });
}

function listAttachments(attachments: readonly string[]): string {
  return attachments.length > 0 ? attachments.map((path) => `- ${path}`).join('\n') : '- (nenhum)';
}

/** The triage sees the request and its attachments, and nothing about branches or the contract. */
export function buildTriagePrompt(input: Pick<PromptInput, 'template' | 'request' | 'attachments'>): string {
  return fill(input.template, { REQUEST: formatRequest(input.request), ATTACHMENTS: listAttachments(input.attachments) });
}
