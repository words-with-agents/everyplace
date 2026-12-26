declare module "*?guide-html" {
  export interface GuideSection {
    readonly title: string
    readonly id: string
    readonly html: string
  }

  const sections: readonly GuideSection[]
  export default sections
}
