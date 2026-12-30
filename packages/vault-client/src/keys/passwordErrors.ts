/** The password given isn't the right one: the account's, or a backup file's */
export class IncorrectPasswordError extends Error {
  constructor() {
    super('Incorrect password')
    this.name = 'IncorrectPasswordError'
  }
}
