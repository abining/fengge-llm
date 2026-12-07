export class AppError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export const fail = (status, code, message, details) => { throw new AppError(status, code, message, details); };

export function errorPayload(error) {
  return error instanceof AppError
    ? { error: error.message, code: error.code, ...(error.details ? { details: error.details } : {}) }
    : { error: '服务暂时不可用，请稍后重试。', code: 'INTERNAL_ERROR' };
}
