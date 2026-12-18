export class HlsDownloadError extends Error {
  readonly detail?: string | undefined

  constructor(message: string, detail?: string) {
    super(message)
    this.name = 'HlsDownloadError'
    this.detail = detail
  }
}
