import { avatar, ContestModel, RecordModel, STATUS, STATUS_SHORT_TEXTS, STATUS_TEXTS, UserModel } from 'hydrooj';
import type { IoiBoardUpdate } from './interface';

type Contest = Awaited<ReturnType<typeof ContestModel.get>>;
type TeamStatus = NonNullable<Awaited<ReturnType<typeof ContestModel.getStatus>>>;
type Submission = NonNullable<Awaited<ReturnType<typeof RecordModel.get>>>;
type User = Awaited<ReturnType<typeof UserModel.getList>>[number];
export type IoiSubmission = Pick<Submission, '_id' | 'contest' | 'domainId' | 'uid' | 'pid' | 'status' | 'score' | 'rejudged'>;

interface Team {
    status: TeamStatus;
    standing: ReturnType<typeof ContestModel.getIoiPenaltyStanding>;
    user?: User;
    resultRevisions: Map<string, number>;
}

const pendingStatuses = new Set([
    STATUS.STATUS_WAITING, STATUS.STATUS_FETCHED, STATUS.STATUS_COMPILING, STATUS.STATUS_JUDGING,
]);

export function isPendingSubmission(record: Submission) {
    return pendingStatuses.has(record.status);
}

export class IoiBoard {
    private readonly teams = new Map<number, Team>();
    private readonly teamByMember = new Map<number, number>();
    private readonly pendingIds = new Set<string>();

    constructor(public contest: Contest, private readonly unknownSchool: string) {}

    private get lockAt() {
        return this.contest.unlocked ? undefined : this.contest.lockAt;
    }

    private addTeam(status: TeamStatus, user?: User) {
        const standing = ContestModel.getIoiPenaltyStanding(this.contest, status, this.lockAt);
        const team = { status, standing, user, resultRevisions: new Map<string, number>() };
        this.teams.set(status.uid, team);
        for (const member of status.members || []) this.teamByMember.set(member, status.uid);
        return team;
    }

    async reload() {
        const { domainId, docId } = this.contest;
        const statuses = await ContestModel.getMultiStatus(domainId, { docId }).toArray();
        const users = await UserModel.getList(domainId, statuses.map((status) => status.uid));
        this.teams.clear();
        this.teamByMember.clear();
        for (const status of statuses) this.addTeam(status, users[status.uid]);
    }

    private async getTeam(uid: number) {
        const known = this.teams.get(this.teamByMember.get(uid) ?? uid);
        if (known) return known;
        const { domainId, docId, allowTeam } = this.contest;
        const teamId = (allowTeam ? await ContestModel.getTeamVid(domainId, docId, uid) : null) ?? uid;
        const cached = this.teams.get(teamId);
        if (cached) {
            this.teamByMember.set(uid, teamId);
            return cached;
        }
        const status = await ContestModel.getStatus(domainId, docId, teamId);
        if (!status) return null;
        const users = await UserModel.getList(domainId, [teamId]);
        return this.addTeam(status, users[teamId]);
    }

    async update(record: IoiSubmission, revision?: number): Promise<IoiBoardUpdate | null> {
        const pending = revision === undefined;
        if (!this.contest.pids.includes(record.pid)) return null;
        const id = record._id.toHexString();
        if (pending && this.pendingIds.has(id)) return null;
        const team = await this.getTeam(record.uid);
        if (!team) return null;

        const journal = team.status.journal || [];
        const existing = journal.find((entry) => entry.rid.equals(record._id));
        if (pending) {
            if (existing && !pendingStatuses.has(existing.status) && !record.rejudged) return null;
            this.pendingIds.add(id);
        } else {
            if (revision <= (team.resultRevisions.get(id) ?? 0)) return null;
            // A result already included in the initial snapshot must not overwrite a newer judgment.
            if (revision <= (team.status.rev ?? 0)
                && (record.score !== existing?.score || record.status !== existing?.status)) return null;
            team.resultRevisions.set(id, revision);
            this.pendingIds.delete(id);
            team.status.journal = journal.filter((entry) => !entry.rid.equals(record._id));
            team.status.journal.push({ rid: record._id, pid: record.pid, status: record.status, score: record.score });
            team.standing = ContestModel.getIoiPenaltyStanding(this.contest, team.status, this.lockAt);
        }

        const frozen = this.lockAt && record._id.getTimestamp() > this.lockAt;
        const { score, penalty, detail } = team.standing;
        const rank = team.status.unrank ? -1 : 1 + [...this.teams.values()].filter((other) => (
            !other.status.unrank && ContestModel.compareIoiPenalty(other.standing, team.standing) < 0
        )).length;
        return {
            id,
            problem: String(record.pid),
            phase: pending ? 'pending' : frozen ? 'frozen' : 'final',
            ...(!pending && !frozen ? {
                score: ContestModel.scaleIoiScore(this.contest, record.pid, record.score || 0),
                verdict: STATUS_SHORT_TEXTS[record.status] || STATUS_TEXTS[record.status],
            } : {}),
            team: {
                id: String(team.status.uid),
                name: team.user?.displayName || team.user?.uname || String(team.status.uid),
                avatar: team.user ? avatar(team.user.avatar) : '',
                institution: team.user?.school || this.unknownSchool,
                rank,
                score,
                penalty,
                problems: this.contest.pids.map((pid) => ({
                    id: String(pid),
                    score: detail[pid]?.score === undefined ? undefined : ContestModel.scaleIoiScore(this.contest, pid, detail[pid].score),
                    verdict: STATUS_SHORT_TEXTS[detail[pid]?.status],
                })),
            },
        };
    }
}
