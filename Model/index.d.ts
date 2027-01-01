export const config: {
    bot: {
        maxRetry: number
    }
    web: {
        password: {
            [key: string]: string
            default: string
        }
    }
    [key: string]: any
}

export const configSave: (value?: typeof config) => Promise<void>

export interface Coverage {
    startDate: string | null
    endDate: string | null
    complete: boolean
    missing: string[]
    days?: number
    missingDates?: string[]
    partialDays?: string[]
    timezone?: string
    startedAt?: number | null
    resumedAt?: number | null
    asOf?: number
}
export type QueryResult<T> = Promise<
    { ok: true, data: T, coverage: Coverage } | { ok: false, code: string, message: string }
>
export interface PageOptions { page?: number, pageSize?: number }
export interface Page { page: number, pageSize: number, pageCount: number, total: number }
export interface CallStats extends Page {
    enabled: boolean
    plugins: Array<{ name: string, count: number }>
    interfaces: Array<{ method: string, path: string, success: number, error: number, pending: number }>
    success: number | null
    error: number | null
    pending: number | null
}
export type Metric = `${'user' | 'group' | 'receive_msg'}${'' | '_full' | '_at'}_count`
    | `${'receive' | 'send'}_${'private' | 'group'}_count` | 'send_msg_count'
    | `${'friend_add' | 'friend_delete' | 'group_increase' | 'group_decrease'}_count`
    | `${'user' | 'friend' | 'group'}_total` | 'replyRate' | 'strictReplyRate' | 'firstReplyRate'
    | 'responseSeconds' | 'turnsPerUser' | 'pendingReplies'
export type Metrics = Record<Metric, number | null>
export interface DailyReport extends Metrics {
    date: string, time: string, beijingDate: string, recorded: boolean
    status: 'ok' | 'partial' | 'missing' | 'disabled' | 'error'
    group_count_note: string, group_count_basis: string | null, activity_count_basis: string | null
}
export interface Overview {
    date: string, days: 7 | 14 | 30, live: boolean, updatedAt: string, timezone: string
    today: DailyReport, yesterday: DailyReport, trend: DailyReport[]
    average: Metrics & { group_count_note?: string }, samples: Record<Metric, number>, change: Metrics
    calls: CallStats | null, callsStatus: DailyReport['status'], callCoverage: Coverage | null
}
export interface AnnualReport {
    year: number
    months: Array<{ month: number, count: number | null }>
    messageCount: number | null
    activeDays: number | null
    averagePerActiveDay: number | null
    firstInteraction: string | null
    longestStreak: { days: number, start: string, end: string } | null
    peakDay: { date: string, count: number } | null
    peakMonth: { month: number, count: number } | null
}
export interface QQBotStats {
    getOverview(options?: { date?: string, days?: 7 | 14 | 30 }): QueryResult<Overview>
    getCalls(options?: PageOptions & { date?: string }): QueryResult<CallStats>
    getUserYear(options: { openid: string, year?: number }): QueryResult<AnnualReport>
    getBotYear(options?: { year?: number }): QueryResult<AnnualReport & { activeUsers: number | null, activeGroups: number | null }>
}
export interface RemovableGroup {
    openid: string, name: string | null, nameSource: 'official' | 'remark' | 'unknown'
    memberCount: number | null, confirmedAt: number | null
}
export interface QQBotQueryApi {
    readonly stats: QQBotStats
    listRemovableGroups(options?: PageOptions): QueryResult<Page & { unknownCount: number, items: RemovableGroup[] }>
    uploadImage(file: string | Uint8Array, options?: { summary?: string, skipHandler?: boolean }): Promise<{ url: string, width?: number, height?: number }>
}
export interface Announcement {
    type?: string, pinned?: boolean, content?: string, publish_time?: string | number
    publisher_name?: string, publisher_openid?: string, images?: string[]
}
export interface QQBotGroupQueryApi {
    getannounce(options?: { cursor?: string, limit?: number }): Promise<{ announces: Announcement[], next_cursor: string }>
    getAnnouncementSnapshot(): QueryResult<{
        groupOpenid: string
        snapshot: { fetchedAt: number, announces: Announcement[] } | null
        lastAttempt: { startedAt: number, finishedAt: number, status: 'success' | 'partial' | 'failed', error: string | null } | null
    }>
}
