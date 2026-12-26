// A dive's task state (PRD §9 state model) and its intent revision (V3-03).
//
//   Idle → Preparing → Listening ⇄ Planning → Executing → Verifying → Planning | Listening
//   Planning | Executing → AwaitingApproval → Planning (approved) | Paused (denied / timed out)
//   any active state → Paused (stop is separate: → Stopping → Idle) · Preparing → Error → Idle
//
// The microphone and capture are not states: a muted microphone stays muted through every move. Every move not in
// the table is refused (and returned false), so a stray event can never, say, take a paused dive back to
// executing — leaving Paused needs an explicit resume or a new instruction, which raises the revision.
export const STATES = ['Idle', 'Preparing', 'Listening', 'Planning', 'Executing', 'Verifying', 'AwaitingApproval', 'Paused', 'Stopping', 'Error'];

const ACTIVE = ['Listening', 'Planning', 'Executing', 'Verifying', 'AwaitingApproval', 'Paused'];
const MOVES = {
  Idle: ['Preparing'],
  Preparing: ['Listening', 'Error', 'Stopping'],
  Listening: ['Planning', 'Stopping'],
  Planning: ['Executing', 'AwaitingApproval', 'Paused', 'Listening', 'Stopping'],
  Executing: ['Verifying', 'AwaitingApproval', 'Paused', 'Stopping'],
  Verifying: ['Planning', 'Listening', 'Paused', 'Stopping'],
  AwaitingApproval: ['Planning', 'Paused', 'Stopping'],
  Paused: ['Planning', 'Stopping'],
  Stopping: ['Idle'],
  Error: ['Idle'],
};

/** Whether a dive may go from `from` to `to`. Stop and errors are allowed from every active state. */
export const canMove = (from, to) => Boolean(MOVES[from]?.includes(to)) || (to === 'Error' && ACTIVE.includes(from));

export class DiveSession {
  constructor({ onChange = () => {} } = {}) {
    this.state = 'Idle';
    this.revision = 0;
    this.reason = null; // why it is paused, or the error
    this.micMuted = false;
    this.onChange = onChange;
    this.history = [];
  }

  /** Moves to `to` when allowed; returns whether it moved. */
  move(to, reason = null) {
    if (to === this.state) return true;
    if (!canMove(this.state, to)) return false;
    const from = this.state;
    this.state = to;
    this.reason = to === 'Paused' || to === 'Error' ? reason : null;
    this.history.push({ from, to });
    if (this.history.length > 200) this.history.shift();
    this.onChange({ from, to, reason, revision: this.revision });
    return true;
  }

  /**
   * A new instruction (a steer, or the first words after a pause): the revision goes up, so every action planned
   * for the old one is refused, and the dive plans again. Returns the new revision.
   */
  revise() {
    this.revision += 1;
    if (['Executing', 'Verifying', 'AwaitingApproval'].includes(this.state)) this.move('Paused', 'instruction changed');
    if (this.state === 'Paused') this.move('Planning');
    return this.revision;
  }

  /** Whether an action planned at `revision` may still run. */
  current(revision) {
    return revision === this.revision && !['Paused', 'Stopping', 'Idle', 'Error'].includes(this.state);
  }

  get active() {
    return ACTIVE.includes(this.state);
  }
}

/** The state as the app's status dot and word (UX-04): what the user sees. */
export const stateLabel = (state) =>
  ({ Idle: 'Ready', Preparing: 'Starting', Listening: 'Listening', Planning: 'Thinking', Executing: 'Working', Verifying: 'Checking', AwaitingApproval: 'Needs your OK', Paused: 'Paused', Stopping: 'Stopping', Error: 'Problem' })[state] ?? state;
