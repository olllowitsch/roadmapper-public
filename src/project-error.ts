export class ProjectError extends Error {
  constructor(readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 425 | 503, message: string) {
    super(message);
  }
}
