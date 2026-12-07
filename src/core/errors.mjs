// 领域错误：携带稳定 code，HTTP 层与场景脚本据此判断。

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export const ErrorCodes = {
  UNKNOWN_BATCH: 'UNKNOWN_BATCH',
  UNKNOWN_TOTE: 'UNKNOWN_TOTE',
  UNKNOWN_CUSTOMER: 'UNKNOWN_CUSTOMER',
  BATCH_CLOSED: 'BATCH_CLOSED',
  TOTE_IN_ACTIVE_BATCH: 'TOTE_IN_ACTIVE_BATCH',
  TOTE_ALREADY_PROMISED: 'TOTE_ALREADY_PROMISED',
  PROMISE_TO_OTHER_CUSTOMER: 'PROMISE_TO_OTHER_CUSTOMER',
  INSUFFICIENT_NET: 'INSUFFICIENT_NET',
  UNCONVERTIBLE_READING: 'UNCONVERTIBLE_READING',
  CONFLICTING_EVIDENCE: 'CONFLICTING_EVIDENCE',
  INVALID_OPERATION: 'INVALID_OPERATION',
  IDEMPOTENCY_CONFLICT: 'IDEMPOTENCY_CONFLICT',
  VALIDATION: 'VALIDATION',
};

export function fail(code, message, details) {
  return new DomainError(code, message, details);
}
