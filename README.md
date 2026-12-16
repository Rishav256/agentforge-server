# AgentForge Server

The backend for [AgentForge](https://github.com/Rishav256/agentforge-web). Postgres, Hasura and Auth on Nhost, plus a few serverless functions that actually run the workflows.

## How a run works

```mermaid
sequenceDiagram
    participant U as You
    participant H as Hasura
    participant E as Engine
    participant DB as Postgres

    U->>H: Run
    H->>E: Action
    E->>DB: reserve quota, create run
    E->>E: execute steps
    E->>DB: hit approval gate, mark as paused
    Note over E,DB: nothing sits around waiting
    U->>H: Approve
    H->>E: Action
    E->>E: execute the rest
    E->>DB: save output, mark as done
```

If you want to read the code, start at `functions/_lib/runWorkflow.ts`.

## A few things I learned the hard way

**The 6 hour bug.** My first proper run through the shared run logic just would not work. Turned out I'd typed a variable as `String!`, but `trigger_type` is a Postgres enum, so Hasura wanted `trigger_type`. I'd never hit it before because the old mutation had `"manual"` hardcoded. One line fix. I have never been so happy to see the word `paused`.

**Quotas are a race.** Read the count, check it, increment it sounds fine until two runs start at once and both get through. It's now a single `UPDATE ... WHERE quota_used < quota_limit`.

**Users will build infinite loops.** A branch that jumps backwards can run forever, so branches can only jump forward.

**"Make an HTTP request to any URL" is a scary feature.** Without checks, someone can point it at your internal network. URLs get resolved and private addresses are blocked.

## Known issues

- Runs are synchronous and functions time out at 10s. Longer workflows need a queue.
- The "is a run already active?" check can race. Wants a partial unique index.
- Approve isn't atomic yet.
- No cleanup for runs that get stuck.
- Webhooks need rate limiting.

## Running it

You'll need Docker, the [Nhost CLI](https://docs.nhost.io) and a [Groq](https://console.groq.com) API key.

```bash
git clone https://github.com/Rishav256/agentforge-server.git
cd agentforge-server
```

Create a `.secrets` file with a value for each `{{ secrets.* }}` in `nhost/nhost.toml`, then run `nhost up`.
