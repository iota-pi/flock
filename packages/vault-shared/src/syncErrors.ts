export class VersionConflictError extends Error {
  constructor(message = 'Version conflict') {
    super(message)
    this.name = 'VersionConflictError'
  }
}
