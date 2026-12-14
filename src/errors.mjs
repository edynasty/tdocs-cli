export class TdocsError extends Error {
  constructor(message, code = 'TDOCS_ERROR', details = undefined) {
    super(message);
    this.name = 'TdocsError';
    this.code = code;
    if (details !== undefined) {
      this.details = details;
    }
  }
}

export class TdocsApiError extends TdocsError {
  constructor(tool, errorCode, errorMsg, traceId = '') {
    const suffix = traceId ? ` (trace_id=${traceId})` : '';
    super(`Tencent Docs API error in ${tool}: [${errorCode}] ${errorMsg || 'unknown error'}${suffix}`, 'API_ERROR', {
      tool,
      errorCode,
      errorMsg,
      traceId,
    });
    this.name = 'TdocsApiError';
    this.tool = tool;
    this.errorCode = errorCode;
    this.errorMsg = errorMsg;
    this.traceId = traceId;
  }
}

export class TdocsAuthError extends TdocsError {
  constructor(message, details = undefined) {
    super(message, 'AUTH_ERROR', details);
    this.name = 'TdocsAuthError';
  }
}

export class TdocsConflictError extends TdocsError {
  constructor(message, details = undefined) {
    super(message, 'CONFLICT_ERROR', details);
    this.name = 'TdocsConflictError';
  }
}

export function maskToken(token) {
  if (!token || typeof token !== 'string') return '';
  const trimmed = token.trim();
  if (!trimmed) return '';
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}
