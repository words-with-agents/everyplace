import { jobsOf, mergeJobs, type JobsAnswer } from "../utils/link-sessions"

/** The fleetjobs reports of this workspace's computers, read live over the link pairings of this browser every 15 s. */
export function useComputerJobs(machineIds: () => string[], options: { poll?: boolean } = {}) {
  const read = useLinkRead<JobsAnswer>("jobs.report", machineIds, { every: 15_000, poll: options.poll })
  const reports = computed(() => {
    const ids = new Set(machineIds())
    return mergeJobs(read.live.value.map(({ answer }) => jobsOf(answer, ids)))
  })
  return { reports, links: read.links, loaded: read.loaded, status: read.status, refresh: read.refresh }
}
