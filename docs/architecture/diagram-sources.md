# Diagram Sources (Mermaid)

Source definitions for system diagrams.

- **Status:** Accepted diagram catalog and review surface
- **Last reviewed:** 2026-11-11, checked at commit 64a8e26
- **Depends on:** System Architecture Overview, Adea TDD, Control Plane TDD, Cortana PRD, Cortana TDD, canonical specifications, and Architecture Decision Records
- **Canonical for:** diagram inventory, titles, captions, owning document, and rendered-image mapping
- **Pi Durable target amendment (8 October 2026):** sources P1 to P3 at the end define the selected planned target; new target renders have not yet been inserted.

The canonical copy is the Diagram Sources (Mermaid) Google Doc in the Adea docs corpus, and this file mirrors it.

- **Version-controlled sources:** each repository owns its product-specific diagram source under its documentation tree. The Google Doc is the canonical cross-product diagram inventory and ownership map.
- **Rendering rule:** edit the owning Mermaid source first, regenerate the rendered image, then replace the corresponding image in the owning document. Do not hand-edit rendered diagrams.
- **Implementation sources:** [Adea desktop shell commands](https://gitlab.com/adea-ai/ade/adea/-/blob/64a8e2621f4facecdfc03c617f73d88c24375943/apps/desktop/shell/src/commands.ts); [WorkspaceEvent SSE route](https://gitlab.com/adea-ai/ade/adea/-/blob/64a8e2621f4facecdfc03c617f73d88c24375943/apps/web/src/start/routes/api/v1/workspaces/%24workspaceId/events.ts); [Cloudflare Worker configuration](https://gitlab.com/adea-ai/ade/adea/-/blob/64a8e2621f4facecdfc03c617f73d88c24375943/apps/web/cloudflare.config.ts). Sources below combine current implementation boundaries with logical target contracts and do not prove completed integration. Where a rendered image differs from its source here, the source governs until the image is regenerated.

## Editing and rendering rules

1. Edit the owning Mermaid definition first.
2. Render and inspect the diagram before replacing the image in its owning Google Doc.
3. Keep headings aligned with the owning document and figure purpose.
4. Do not hand-edit rendered diagram images.
5. Physical provider resource names such as R2 bucket names, Wrangler bindings, and hosted-database project IDs are deployment configuration, not domain identifiers.
6. Adea and Control Plane may share a Cloudflare account/provider, but they use separate bucket/credential authority. The Control Plane `ctrl-plane` bucket is not Adea Artifact storage.

## Rendered panels

Rendered panels updated 1 Oct 2026:

- System Architecture: Figures 1a and 1b, from source 2
- Adea TDD: Figures 1a and 1b, from source 3
- Security & Trust Model: Figures 2a through 2c, from source 8

## 1. Adea PRD: Product Architecture

```mermaid
flowchart TB
    U([User]) --> HQ[Adea Workspace]
    HQ --> CP[Control Plane]
    CP --> CPO{Optional ContextProvider?}
    CPO -->|No / disabled| EP[Immutable ExecutionPlan]
    CPO -->|Yes| CXT[Validated ContextContribution]
    CXT --> EP
    EP --> TW[Durable Workflow Lifecycle]
    TW --> RA[Runtime Adapter]
    RA --> PI[Managed Pi]
    RA --> ACP[ACP Adapter]
    ACP --> EXT[External Harnesses]
    PI --> MT[Models & Tools]
    EXT --> MT
```

## 2. System Architecture Overview

```mermaid
flowchart TB
    subgraph HQ["Adea: First-Party Product"]
        C[Desktop / Web / Mobile UI<br/>Conventional + optional Agent Sim workspace]
        APPUI[Adea packages/ui<br/>@adea-ai/app-ui Product Adapters]
        SPATIAL[Public Spatial Contracts / Manifest Mirrors]
        LOADER[Optional cross-origin hosted Sim frame / web builds only]
        API[Application Services]
        PROXY[Same-origin Plugin Proxy / Core Catalog + Install Requests]
        HQDB[(Adea Railway PostgreSQL via Hyperdrive / Cloud-Safe Metadata + Sealed Conversation Ciphertext)]
        RELAY[PiDeviceRelay Durable Object / Sealed Envelopes]
        EVT[Cloudflare Worker WorkspaceEvent SSE / PostgreSQL WorkspaceEvents]
    end
    subgraph CP["Control Plane: Open Source / Apache-2.0"]
        CPAPI[Control API / Public SDK]
        POL[Profiles / Skills / ProjectState / Context Policy]
        CPO{Optional ContextProvider?}
        PLAN[Immutable ExecutionPlan]
        TW[Durable Workflow Lifecycle: embedded SQLite queue]
        RA[Runtime Adapters]
        TG[Tool Gateway / Shared Integrations / MCP]
        APPROVAL[Control Plane Approval / Execution Authority]
        MG[Model Gateway]
        SB[SandboxProvider]
        CPDB[(PersistenceProvider: SQLite on device / Railway PostgreSQL managed cloud)]
    end
    subgraph CT["Optional Context / Memory Providers"]
        CTAPI[Cortana: Preferred / Desktop / MCP / HTTP / CLI]
        CB[Bounded ContextBundle]
        CTDB[(Cortana Local SQLite Brain)]
        ALT[Other Compatible Provider]
        ALTDB[(Alternate Provider-Owned Store)]
    end
    subgraph Consumers["Independent Consumers"]
        PC[Partner / Independent Client]
        AH[External Agent or Harness]
    end
    subgraph RuntimeInfra["Runtime Infrastructure and Concrete Runtimes"]
        RG[Runtime Gateway - non-co-located RuntimeNode only]
        DR[RuntimeDrivers]
        PI[Managed Pi]
        EXT[ACP External Harnesses]
    end
    subgraph SharedUI["Public Shared Libraries"]
        UILIB[ui Repository / @adea-ai/ui]
        THEMES[themes Repository / @adea-ai/themes]
    end
    subgraph Plugins["Public Plugin Toolkit / Static Compiler"]
        REG[OpenAI / Cursor / Two Anthropic Registries]
        CATALOG[Compiled Plugin Catalog / No Execution]
    end
    subgraph PublicBrowse["Public Read-only Browsing Assets"]
        INDEX[Public Catalog Index / Digest + Catalog ID Checked]
        ICONS[HTTPS Icon Assets / Compiled, Upstream, or Fallback]
    end
    subgraph PrivateSpatial["Private Spatial Implementation"]
        ENGINE[Private agent-sim Engine]
        ASSETS[Private Assets]
        EXPORT[Authorized Spatial Release Export]
    end
    UILIB -. shared primitives .-> APPUI
    THEMES -. shared palettes .-> APPUI
    APPUI -. product adaptation .-> C
    UILIB -. UI primitives .-> CTAPI
    THEMES -. UI palettes .-> CTAPI
    SPATIAL -. public interface .-> LOADER
    LOADER -. optional Sim surface .-> C
    ENGINE --> EXPORT
    ASSETS --> EXPORT
    EXPORT -. session-gated private assets .-> LOADER
    REG --> CATALOG
    API -. same-origin core catalog / install request .-> PROXY
    PROXY -. core catalog / install request .-> CPAPI
    CPAPI -. core catalog read request .-> CATALOG
    CATALOG -. core catalog data / no execution .-> CPAPI
    CPAPI -. governs .-> APPROVAL
    APPROVAL -. required for execution .-> TG
    C --> API
    API <--> HQDB
    API --> EVT
    EVT --> C
    API -->|Local/direct or ordinary service API| CPAPI
    API -->|Remote web/mobile command| RELAY
    RELAY -->|Metadata + HPKE ciphertext| CPAPI
    API -->|Optional first-party configuration and browsing| CTAPI
    PC --> CPAPI
    PC --> CTAPI
    AH --> CTAPI
    CPAPI --> POL
    POL --> CPO
    POL <--> CPDB
    PLAN <--> CPDB
    CPO -->|None / disabled| PLAN
    CPO -->|Cortana| CTAPI
    CPO -->|Alternate| ALT
    PLAN --> TW
    TW --> RA
    RA --> TG
    RA --> MG
    RA --> SB
    RA --> DR
    RA -->|Remote RuntimeNode only| RG
    CPAPI -. Provider inventory / policy / scoped request .-> CTAPI
    CPAPI -. Provider inventory / policy / scoped request .-> ALT
    CTAPI <--> CTDB
    CTAPI --> CB
    ALT <--> ALTDB
    ALT --> ACB[Bounded Alternate Provider Response]
    CB -. Validated ContextContribution .-> PLAN
    ACB -. Validated ContextContribution .-> PLAN
    RG --> DR

    DR --> PI
    DR --> EXT

    NOTE[Public service contracts; no cross-database reads or shared credentials; public checkout needs no private source]
    HQDB -. isolated .-> NOTE
    CPDB -. isolated .-> NOTE
    CTDB -. isolated .-> NOTE
    ALTDB -. isolated .-> NOTE
    NONE[No provider is a supported baseline] -. no dependency .-> PLAN
    C -. direct read-only index .-> INDEX
    C -. direct HTTPS images .-> ICONS
```

## 3. Adea TDD: Application Architecture

```mermaid
flowchart TB
    U([User]) --> CL[Adea Client]
    subgraph Client["Client Layer"]
        CL -. web builds only .-> S[Optional cross-origin hosted Sim frame]
        CONTRACT[Public Spatial Contracts / Manifest Mirrors] -. interface .-> S
        APPUI[Adea packages/ui / @adea-ai/app-ui] -. product adapters .-> CL
        CL --> L[Slack-style Channel / List View]
        CL --> UI[Task, Agent, Kanban, Settings]
        CL --> EC[Event Client]
    end
    subgraph App["Adea Application Services"]
        AUTH["Better Auth<br/>via @adea-ai/auth"]
        API[API]
        PROXY[Same-origin Plugin Proxy / Core Catalog + Install Requests]
        WS[Workspace / Agent / Task / Canonical Conversation Services]
        RELAY[PiDeviceRelay / Sealed Envelopes]
        EV[Cloudflare Worker WorkspaceEvent SSE]
        DB[(Railway PostgreSQL via Hyperdrive / Drizzle Cloud Metadata + Sealed Conversation Ciphertext)]
    end
    CL --> AUTH
    CL <--> LC[(AES-GCM Local Content Files / Owner-only Device Key)]
    AUTH --> API
    API --> WS
    WS --> DB
    CL -->|Local direct| CP[Local Control Plane]
    API --> RELAY
    RELAY -->|Remote metadata + HPKE ciphertext| CP
    CP --> API
    WS --> EV
    EV --> EC
    subgraph Shared["Public Shared Libraries"]
        UILIB[ui Repository / @adea-ai/ui]
        THEMES[themes Repository / @adea-ai/themes]
    end
    subgraph AppConsumers["Application Consumers"]
        CORTANA[Cortana UI Consumer]
    end
    subgraph PublicBrowse["Public Read-only Browsing Assets"]
        INDEX[Public Catalog Index / Digest + Catalog ID Checked]
        ICONS[HTTPS Icon Assets / Compiled, Upstream, or Fallback]
    end
    subgraph Private["Private Spatial Implementation"]
        ENGINE[Private agent-sim Engine]
        ASSETS[Private Assets]
        EXPORT[Authorized Spatial Release Export]
    end
    subgraph Plugins["Public Plugin Toolkit / Static Compiler"]
        REG[OpenAI / Cursor / Two Anthropic Registries]
        CATALOG[Compiled Plugin Catalog / No Execution]
    end
    UILIB -. shared primitives .-> APPUI
    THEMES -. shared palettes .-> APPUI
    UILIB -. shared primitives .-> CORTANA
    THEMES -. shared palettes .-> CORTANA
    ENGINE --> EXPORT
    ASSETS --> EXPORT
    EXPORT -. session-gated private assets .-> S
    REG --> CATALOG
    API -. same-origin core catalog / install request .-> PROXY
    PROXY -. core catalog / install request .-> CP
    CP -. core catalog read request .-> CATALOG
    CATALOG -. core catalog data / no execution .-> CP
    CP -. execution authority .-> APPROVAL[Control Plane Approval / Execution Policy]
    CL -. direct read-only index .-> INDEX
    CL -. direct HTTPS images .-> ICONS
```

## 4. Adea TDD: Remote-Origin Product Event Flow

```mermaid
sequenceDiagram
    actor U as User
    participant C as Adea Client Surface
    participant A as Adea API
    participant X as PiDeviceRelay
    participant P as Selected Control Plane Host
    participant T as Durable Workflow Lifecycle
    participant RA as Runtime Adapter
    participant G as DirectLocalRuntimeTransport or Runtime Gateway
    participant R as Runtime
    participant E as Cloudflare Worker WorkspaceEvent SSE
    participant D as Event Store
    U->>C: User action
    C->>A: Remote semantic command / encrypted content
    A->>X: Route metadata + HPKE envelope
    X->>P: Deliver without plaintext access
    P->>P: Decrypt/validate content at selected host
    P->>T: Start durable workflow
    T->>RA: Invoke approved runtime activity
    RA->>G: Dispatch normalized runtime command
    G->>R: Execute through selected runtime path
    R-->>G: Progress / result
    G-->>RA: Correlated runtime messages
    RA-->>P: Normalized runtime events / result
    P-->>A: Normalized execution event
    A->>D: Transaction: update product state + append WorkspaceEvent
    D-->>E: Committed event available
    E-->>C: SSE WorkspaceEvent
    C->>C: Update/invalidate TanStack Query cache idempotently
    Note over C,D: Reconnect uses replay cursor to recover missed events
```

## 5. Control Plane TDD: Execution & Orchestration

```mermaid
flowchart TB
    RQ[Execution Request] --> AUTH[Validate Authorization]
    AUTH --> RES[Resolve AgentProfile / Skills / ProjectState / Context Policy]
    RES --> CPO{Optional ContextProvider?}
    CPO -->|No / disabled| EP[Compile immutable ExecutionPlan]
    CPO -->|Yes| CXT[Request / Validate ContextContribution]
    CXT --> EP
    EP --> TW[Durable Lifecycle: embedded SQLite queue]
    TW --> RA[Runtime Adapter]
    RA --> RT{Runtime}
    RT -->|Managed| PI[Managed Pi]
    RT -->|External| ACP[ACP Adapter]
    ACP --> EXT[External Harness]
    PI --> OUT[Normalized Result / Events]
    EXT --> OUT
    OUT --> REC[Reconciliation]
    REC --> PS[(ProjectState)]
```

## 6. Control Plane TDD: Context & Delegation Lifecycle

```mermaid
flowchart TB
    PS[(ProjectState)] --> SEL[Relevance Selection]
    SEL --> CPO{ContextProvider policy}
    CPO -->|No provider| CP[ContextPackage]
    CPO -->|Provider| CXT[Validated ContextContribution]
    CXT --> CP
    CP --> P[Parent Execution]
    P --> D{Delegate?}
    D -->|No| R[Result]
    D -->|Yes| W1[Worker A]
    D -->|Yes| W2[Worker B]
    W1 --> FAN[Reconciliation]
    W2 --> FAN
    P --> FAN
    FAN --> A{Promote durable output?}
    A -->|Yes| PS
    A -->|No| R
    FAN --> R
```

## 7. Control Plane TDD: Runtime Adapter Architecture

```mermaid
classDiagram
    class RuntimeAdapter {
      +describe()
      +capabilities()
      +validate(request)
      +startExecution(request)
      +cancelExecution(id)
      +resumeExecution(ref)
      +streamEvents(id)
      +collectArtifacts(id)
    }
    class ManagedPiAdapter
    class ACPAdapter
    class RuntimeTransport
    class DirectLocalRuntimeTransport
    class RemoteRuntimeGatewayTransport
    class RuntimeGateway
    class RuntimeDriver {
      +describeOperations()
      +execute(command)
      +cancel(commandId)
      +reconcile(commandId)
    }
    class ManagedPiDriver
    class ACPDriver
    class ManagedPi
    class ExternalHarness
    RuntimeAdapter <|-- ManagedPiAdapter
    RuntimeAdapter <|-- ACPAdapter
    ManagedPiAdapter --> RuntimeTransport
    ACPAdapter --> RuntimeTransport
    RuntimeTransport <|-- DirectLocalRuntimeTransport
    RuntimeTransport <|-- RemoteRuntimeGatewayTransport
    DirectLocalRuntimeTransport --> RuntimeDriver
    RemoteRuntimeGatewayTransport --> RuntimeGateway
    RuntimeGateway --> RuntimeDriver
    RuntimeDriver <|-- ManagedPiDriver
    RuntimeDriver <|-- ACPDriver
    ManagedPiDriver --> ManagedPi
    ACPDriver --> ExternalHarness
```

## 8. Security & Trust Model: Trust Boundaries

```mermaid
flowchart LR
    U([User]) --> B[Browser / Adea Client]
    subgraph AppCloud["Adea Application Trust Zone"]
        AUTH["Better Auth<br/>via @adea-ai/auth"]
        API[Adea API]
        DB[(Adea Railway PostgreSQL via Hyperdrive / Cloud-Safe Metadata + Sealed Conversation Ciphertext)]
        RELAY[PiDeviceRelay / Sealed Envelopes]
        EG[Cloudflare Worker WorkspaceEvent SSE]
        ART["Product-owned Artifact metadata / access service boundary"]
        BLOB[(Adea Cloudflare R2 - separate product bucket)]
    end
    subgraph Control["Selected Control Plane Trust Zone - device or managed cloud"]
        CP[Control Plane]
        CDB[(Control Plane SQLite on device / Railway PostgreSQL managed cloud)]
        SEC[(OS Secure Storage / Managed Secrets / Credential Leases)]
        RG[Runtime Gateway - non-co-located RuntimeNode only]
        TG[Tool Gateway / PolicyDecisionPoint]
        CG[ContextProvider Registry / Policy / Adapters]
        MG[Model Gateway]
        SB[SandboxProvider]
    end
    subgraph Local["User Device Trust Zone"]
        LC[(Encrypted Adea Local Content)]
        CCD[Workspace Content Key / wrapped per approved device]
        RH[Desktop Local Runtime Host]
        MP[Managed Local Pi]
        EH[External Harnesses]
        CT[Cortana / Local Context Provider]
    end
    subgraph External["External Provider / Connector Trust Zone"]
        PR[Models / Tools / Connectors / Sandbox Provider]
        XP[Remote Context / Memory Provider]
    end
    B --> AUTH
    B --> CCD
    CCD <-->|Sealed conversation ciphertext| DB
    AUTH --> API
    API --> DB
    API --> EG
    EG --> B
    API --> ART
    ART --> BLOB
    API -->|Cloud-safe service calls| CP
    API --> RELAY
    RELAY -->|Remote product command / HPKE| CP
    CP --> CDB
    CP --> SEC
    CP -->|Non-co-located RuntimeNode only| RG
    CP --> TG
    CP --> CG
    CP --> MG
    CP --> SB
    RG <-->|Outbound authenticated runtime channel| RH
    RH --> MP
    RH --> EH
    RH --> CT
    MP --> PR
    EH --> PR
    TG --> PR
    MG --> PR
    SB --> PR
    CG -->|Non-co-located provider request| XP
    CG -->|Co-located provider request| RH
```

## 9. Data Model & API: Domain Relationships

```mermaid
erDiagram
    USER ||--o{ MEMBERSHIP : has
    WORKSPACE ||--o{ MEMBERSHIP : contains
    WORKSPACE ||--o{ PROJECT : contains
    WORKSPACE ||--o{ AGENT : contains
    WORKSPACE ||--o{ TASK : contains
    WORKSPACE ||--o{ CONTENT_REF : owns
    WORKSPACE ||--o{ CHANNEL : contains
    CHANNEL ||--o{ MESSAGE : contains
    TASK ||--o| CONTENT_REF : private_content
    MESSAGE ||--o| CONTENT_REF : private_body
    AGENT ||--o{ TASK : assigned
    TASK ||--o{ EXECUTION_REF : references
    AGENT }o--|| AGENT_PROFILE_REF : uses
    WORKSPACE ||--o{ WORKSPACE_EVENT : emits
    WORKSPACE ||--o{ RUNTIME_CONNECTION_VIEW : surfaces
    RUNTIME_CONNECTION_VIEW ||--o{ EXTERNAL_SESSION_VIEW : exposes
    WORKSPACE ||--o{ CONTEXT_PROVIDER_VIEW : configures
    CONTEXT_PROVIDER_VIEW ||--o{ MEMORY_WRITE_PROPOSAL_VIEW : surfaces
```

## 10. Data Model & API: Task and Execution State Machines

```mermaid
stateDiagram-v2
    state "Adea Task" as Task {
        [*] --> Created
        Created --> Queued
        Queued --> Running
        Running --> AwaitingInput
        AwaitingInput --> Running
        Running --> Succeeded
        Running --> Failed
        Running --> Cancelled
    }
    state "Control Plane Execution" as Execution {
        [*] --> ECreated
        ECreated --> EQueued
        EQueued --> ERunning
        ERunning --> EAwaitingInput
        EAwaitingInput --> ERunning
        ERunning --> ESucceeded
        ERunning --> EFailed
        ERunning --> ECancelled
        ERunning --> ETimedOut
    }
```

## 11. Nifty League Partnership: Product Boundary

```mermaid
flowchart LR
    subgraph HQ["Adea"]
        W[Private Home / Office]
        P[Productivity / Agentic Tooling]
    end
    T[Exit Gate / Transition]
    subgraph NW["Nifty World"]
        S[Online Social World]
        G[Games / Activities]
    end
    W --> T --> S
    S --> T --> W
    P -. remains in Adea .- W
    S --> G
```

## 12. Nifty League Partnership: Cross-Product Handoff

```mermaid
sequenceDiagram
    actor U as User
    participant H as Adea
    participant I as Integration Service
    participant N as Nifty World
    U->>H: Exit through gate
    H->>I: Request signed handoff
    I-->>H: Short-lived identity/session token + return route
    H->>N: Navigate with handoff
    N->>I: Validate token
    I-->>N: Minimum identity + avatar mapping
    N-->>U: Enter Nifty World
    U->>N: Return to Adea
    N->>H: Navigate to signed return route
    Note over H,N: Productivity context, conversations, tasks, and credentials are not transferred
```

## 13. MVP Local-First Runtime Topology (desktop and VPS)

```mermaid
flowchart TB
    subgraph Clients["Adea Clients"]
        D[Desktop App / Full Workspace]
        W[Web Companion / Slack-style Workspace]
        M[Mobile Companion / Slack-style Workspace]
    end
    subgraph Cloud["Adea Cloud Coordination"]
        APP[Application Services]
        DB[(Railway PostgreSQL via Hyperdrive / Drizzle Cloud Metadata + Sealed Conversation Ciphertext)]
        RELAY[PiDeviceRelay Durable Object / Sealed Envelopes]
        META[(Workspace / Channel / Message / Task Status Metadata)]
        EVT[Sync / Events]
    end
    subgraph RuntimeTransportInfra["Control Plane Runtime Transport"]
        RG[Runtime Gateway - non-co-located RuntimeNode only]
    end
    subgraph Local["Paired Developer Device / local_device"]
        LC[(AES-GCM Adea Local Content Files / Owner-only Device Key)]
        LCP[Local All-in-One Control Plane / Embedded SQLite Durable Queue / node:sqlite]
        RH[Local Runtime Host]
        MPI[Managed Local Pi]
        MPD[ManagedPiDriver]
        ACPD[ACPDriver]
        CPD[ContextProviderDriver]
        EXT[Claude Code / Codex / OpenCode / User Pi]
        ENV[Local Projects / Tools / Shell]
        CT[Optional Cortana / Local Context Provider]
    end
    subgraph Hosted["User-Controlled VPS / local_device via adea serve"]
        HCP[VPS Local / pi-host Control Plane / SQLite / embedded queue]
        HRT[VPS Local Runtime Host]
        HPI[Managed Pi / ACP Harnesses]
        HCT[Optional Co-located Cortana / Context Provider]
    end
    D <--> APP
    W <--> APP
    M <--> APP
    APP <--> DB
    APP --> RELAY
    APP <--> META
    APP --> EVT
    RELAY <--> LCP
    RELAY <--> HCP

    LCP -. non-co-located runtime only .-> RG
    HCP -. non-co-located runtime only .-> RG
    RG <--> RH

    HCP --> HRT
    HCP --> HCT
    HRT --> HPI
    LC <--> D
    D -->|Local direct| LCP
    LCP -->|DirectLocalRuntimeTransport| RH
    EVT --> D
    EVT --> W
    EVT --> M
    RH --> MPD
    MPD --> MPI
    RH --> ACPD
    ACPD --> EXT
    RH --> CPD
    CPD --> CT
    MPI --> ENV
    EXT --> ENV
```

## 14. Consumer Remote-Control Topology (managed cloud runs no execution)

```mermaid
flowchart LR
    C[Desktop / Web / Mobile] --> APP[Adea Cloud Application Services]
    APP --> RELAY[PiDeviceRelay Durable Object / Sealed Envelopes]
    APP --> X{Execution Location}
    X -->|Local| RELAY
    RELAY --> LCP[Local Control Plane]
    X -->|VPS| RELAY
    RELAY --> HCP[VPS Local / pi-host Control Plane]
    APP --> CCP[Managed-Cloud control-api / Accounts, Configuration, Device-Relay Brokering / No Execution]
    LCP --> L[Desktop RuntimeNode / local_device]
    HCP --> H[VPS RuntimeNode / local_device]
    L --> LH[Local Harnesses / Pi]
    H --> HH[VPS Harnesses / Pi]
    P[(Cloud-Safe Workspace / Product Metadata)] <--> APP
    LC[(Encrypted Local Private Content)] <--> C
    ES[(Sealed Conversation Ciphertext)] <--> APP
    ES <--> C
    LPS[(Local ProjectState / Execution State)] <--> LCP
    HPS[(VPS Local ProjectState / Execution State)] <--> HCP
    CPS[(Managed-Cloud Railway PostgreSQL / Accounts and Configuration)] <--> CCP
```

## 15. Identity and Principal Mapping

```mermaid
flowchart LR
    AUTH[Better Auth] --> AB["@adea-ai/auth"]
    AB --> AI[(AuthIdentity)]
    AI --> U[(Stable Adea User)]
    U --> UP[User PrincipalRef]
    UP --> MEM[Workspace Membership and Permissions]
    DS[Desktop App Session] --> UP
    RN[(RuntimeNode Registration)] --> DP[Device PrincipalRef]
    CP[Control Plane Service] --> SP[Service PrincipalRef]
    AG[Persistent Agent] --> AP[Agent PrincipalRef]
    WK[Worker] --> WP[Worker PrincipalRef]
    DP -. separate credential lifecycle .- DS
    SP -. separate credential lifecycle .- UP
```

## 16. Desktop Authentication Boundary

```mermaid
sequenceDiagram
    actor U as User
    participant D as Packaged Electrobun Bun CEF Desktop
    participant B as System Browser
    participant A as Adea Auth Broker
    participant N as Better Auth via @adea-ai/auth
    U->>D: Sign in
    D->>D: Create state, nonce, PKCE verifier
    D->>B: Open authorization URL
    B->>N: Authenticate user
    N-->>A: Provider callback
    A-->>B: One-time desktop callback code
    B->>D: Deep link or secure loopback callback
    D->>A: Exchange code plus PKCE verifier
    A-->>D: Desktop application session
    Note over D,A: Browser cookies, RuntimeNode signing keys, RuntimeNode command-encryption keys, and workspace content keys are distinct credentials
```

## 17. RuntimeNode Ownership and Command Channel

```mermaid
flowchart LR
    subgraph AgentHQ["Adea Application Services"]
        RN[(RuntimeNode Registry)]
        PAIR[Pairing / Rotation / Revocation]
        RELAY[PiDeviceRelay Durable Object]
    end
    subgraph Control["Control Plane"]
        RC[(RuntimeConnection)]
        RA[RuntimeAdapter]
        PC[(ContextProviderConnection)]
        CA[ContextProviderAdapter]
    end
    subgraph Gateway["Runtime Infrastructure"]
        RG[Runtime Gateway - non-co-located RuntimeNode only]
    end
    subgraph Device["Paired local_device RuntimeNode: desktop or VPS"]
        HOST[Local Runtime Host]
        DR[RuntimeDriver]
        MP[ManagedPiDriver]
        AD[ACPDriver]
        PI[Managed Local Pi]
        EXT[External Harness]
        CT[Optional Local Context Provider]
    end
    PAIR --> RN
    RC -->|attached to| RN
    RA --> RC
    RA --> DR
    RA -->|Remote RuntimeNode only| RG
    CA --> PC
    CA -->|Co-located provider| CT
    CA -->|Non-co-located provider| RP[Provider-Neutral Remote Transport]
    RP --> CT
    HOST <-->|Outbound authenticated relay socket| RELAY
    HOST <-->|Non-co-located runtime channel| RG
    HOST --> DR
    DR --> MP --> PI
    DR --> AD --> EXT
    PC -->|available through| RN
    RN -. Ed25519 auth identity / authorization .-> RG
    RN -. separate X25519 command-encryption key registered with Adea .-> PAIR
```

## 18. Remote-Origin Cross-Service Command and Event Consistency

```mermaid
sequenceDiagram
    actor U as User
    participant A as Adea API
    participant X as PiDeviceRelay
    participant AD as Adea Database
    participant P as Selected Control Plane Host
    participant CD as Control Plane Database
    participant G as DirectLocalRuntimeTransport or Runtime Gateway
    participant N as RuntimeNode
    participant E as Cloudflare Worker WorkspaceEvent SSE
    participant C as Client
    U->>A: Submit Task
    A->>AD: Transaction: cloud-safe Task metadata + sealed ciphertext ref
    A->>X: Route request metadata + HPKE envelope
    X->>P: Deliver request_id/idempotency/payload_hash + ciphertext
    P->>P: Endpoint decrypt + scope/schema validation
    P->>CD: CommandInbox dedupe plus logical Execution and ExecutionPlan
    P->>CD: Durable workflow / invocation reference
    P->>G: Expiring command_id over selected local/remote transport
    G->>N: At-least-once RuntimeCommand
    N-->>G: Ack, progress, result, or reconciliation_required
    G-->>P: Correlated runtime messages
    P-->>A: Versioned Control Plane events
    A->>AD: EventInbox plus product state plus WorkspaceEvent
    E->>AD: Poll committed events every 1s, backing off to 5s when idle
    E-->>C: SSE replay and live WorkspaceEvents
    Note over P,N: Remote-origin example: local desktop may submit the same versioned/idempotent contract directly to local Control Plane. Ambiguous non-idempotent external effects are not retried automatically
```

## 19. ProjectState Concurrency and Promotion

```mermaid
sequenceDiagram
    participant E1 as Execution A
    participant E2 as Execution B
    participant P as Promotion Service
    participant S as ProjectState Store
    participant R as Reviewer or Policy
    E1->>P: StatePromotionProposal at revision 12
    E2->>P: StatePromotionProposal at revision 12
    P->>S: Compare-and-swap expected_revision 12
    S-->>P: Commit revision 13
    P->>S: Compare-and-swap expected_revision 12
    S-->>P: Conflict with current revision 13
    P->>R: Classify compatible, superseding, or review-required
    R->>S: Rebase, merge, approve, or reject
    S-->>P: New immutable revision when approved
    Note over E1,S: ContextPackages pin the exact ProjectState revision and item versions used
```

## 20. Project Root Grant and Context Promotion

```mermaid
flowchart LR
    U([User]) --> G[Authorize project root / RootBookmark]
    G --> CM[(Device-local RootBookmark)]
    G --> NM[(Canonical Root on Device)]
    CP[Control Plane Context Builder] --> R[Bounded LocalContextRequest]
    R --> CM
    R --> NM
    NM --> B[Excerpts / Hashes / Index / Local Artifact References]
    B --> C[ContextPackage]
    B --> D{Promote durable output?}
    D -->|ProjectState| P[StatePromotionProposal]
    D -->|Cloud Artifact| A[Artifact Upload Intent]
    D -->|No| L[Remain Local]
    A --> V[Adea Cloudflare R2 via Artifact access boundary]
    Note[Absolute paths never enter cloud product state]
    NM -. enforces .-> Note
```

## 21. Artifact Storage and Lifecycle

```mermaid
flowchart LR
    U[User Upload] --> P[Pending Artifact Metadata]
    R[Runtime Output] --> P
    X[External System] --> ER[External Reference]
    P --> D{Byte Location}
    D --> L[Local RuntimeNode]
    D --> C[Adea Cloudflare R2 - explicit cloud promotion]
    D --> ER
    L -->|Explicit authorized promotion| C
    C --> V[Verify Ownership / Size / Digest / Media Type]
    V --> S{MalwareScanner / ClamAV + File-Class Policy}
    S -->|Pass| A[Available]
    S -->|Block| Q[Quarantined]
    S -->|Failure| F[Failed]
    A --> DL[Short-Lived Authorized Read]
    A --> RET[Retention and Deletion Job]
    RET --> DEL[Deleted Tombstone]
    META[(Stable Artifact ID and Metadata)] --> P
    META --> ER
    META --> A
```

## 22. Event Gateway Horizontal Scale and Replay

```mermaid
flowchart TB
    DB[(Adea Railway PostgreSQL WorkspaceEvent Log / retained window set by operator)]
    W[Per-stream catch-up poll: 1s while active, backing off to 5s when idle]
    G1[Cloudflare Worker WorkspaceEvent SSE A]
    G2[Cloudflare Worker WorkspaceEvent SSE B]
    C1[Desktop or Web Client]
    C2[Another Client]
    DB --> G1
    DB --> G2
    DB -. committed events .-> W
    W -. poll .-> G1
    W -. poll .-> G2
    C1 -->|HMAC-authenticated opaque cursor| G1
    C2 -->|HMAC-authenticated opaque cursor| G2
    G1 -->|Replay then live SSE| C1
    G2 -->|Replay then live SSE| C2
    G1 -. any instance can recover .-> DB
    G2 -. any instance can recover .-> DB
    DB --> R[Current-State Resync when Cursor Is Outside Retention]
```

## 23. Cortana TDD: Local Runtime and Data Flow

```mermaid
flowchart TB
    subgraph Sources[Approved Sources]
        N[Apple Notes]
        G[Google Drive / Gmail / Calendar]
        B[Buzz]
        C[Code / Filesystem / GitHub]
        X[Slack / Discord / External JSONL]
    end
    subgraph Cortana[Cortana Local Product]
        A[Authorization and Bounded Validation]
        I[Connector / Filesystem Ingestion]
        D[Normalized Document]
        S[(SQLite Canonical Store)]
        E[Embedding Provider]
        R[Hybrid Retrieval]
        M[Native Memory]
        CB[Bounded ContextBundle]
        UI[Desktop / HTTP / MCP / CLI]
    end
    N --> A
    G --> A
    B --> A
    C --> A
    X --> A
    A -->|Explicit approved sync| I
    I --> D
    D --> S
    E --> S
    S --> R
    S --> M
    UI --> R
    UI --> M
    R --> CB
    M --> CB
    CB --> UI
    Note[Partial, sampled, failed, cancelled, or no-reconcile runs cannot delete absent records]
    I -. safety contract .-> Note
```

## 24. Optional Context / Memory Provider Integration

```mermaid
flowchart TB
    T[Client Task / User Intent] --> P[Control Plane ContextProviderPolicy]
    P --> M{disabled / preferred / required}
    M -->|No provider| CP[Control Plane ContextPackage]
    M -->|Provider| MAP[Authorized Provider Connection / Scope Mapping]
    MAP --> AUTH[Least-Privilege Provider Principal]
    AUTH --> AD[ContextProvider Adapter / Approved Transport]
    AD --> D{Selected Provider}
    D -->|Cortana| C[Cortana]
    D -->|Alternate| X[Compatible Alternate Provider]
    C --> B[Revisioned Bounded ContextBundle]
    X --> XB[Bounded Provider Response]
    B --> V[Validate Contract / Scope / Provenance / Revisions / Digest / Budget / Degradation]
    XB --> V
    V --> CC[Normalized ContextContribution]
    CC --> CP
    CP --> EP[Immutable ExecutionPlan]

    EP --> R[Selected Runtime / Harness]
    PS[(ProjectState)] --> CP
    A[Artifacts / Task State / Permissions / Success Criteria] --> CP
    C -. does not own .-> PS
    X -. does not own .-> PS
    PM[ProjectState Promotion] -. separate explicit effect .-> PS
    MW[MemoryWriteProposal] -. approval / policy / idempotency .-> WC{Provider write capability}
    WC -->|Cortana| C
    WC -->|Alternate| X
    L[Co-located Provider Access] --> DL[Direct Local-Service Transport]
    DL --> AD
    RP[Non-co-located Provider Access] --> PRT[Authenticated Provider-Neutral Remote Transport]
    PRT --> AD
    Note[No direct provider database access, scope broadening, reusable credential exposure, or silent corpus upload]
    AD -. trust boundary .-> Note
    N[No provider] -. fully supported baseline .-> CP
```

## Pi Durable target sources (8 October 2026)

- **Status:** Accepted target source specification; implementation planned; new target renders not yet inserted.

This addition supplies the selected Pi Durable target topology and conversation/job boundary diagrams. Repository-owned source files must receive matching versioned changes during implementation before rendered replacements are claimed current.

### Target P1. Global conversations and scoped execution

Owning documents: Adea PRD, System Architecture Overview, Adea TDD, Control Plane TDD. Target captions must identify this as planned, not delivered. Existing repository boundaries and optional Cortana remain.

```mermaid
flowchart TB
    UI["Adea Desktop / Web / Mobile"] --> NAV["Global Agents and Conversations"]
    NAV --> ACL["Conversation audience and Agent enlistment grants"]
    ACL --> LOG[("One canonical conversation message log")]
    ACL --> CTX["Isolated context per conversation and Agent"]
    CTX --> PI["Device Pi Durable lead (pi-host)"]
    PI --> JOB["Durable product job admission and receipt"]
    UI -->|"Direct project/session; no lead model call"| JOB
    JOB --> POLICY["Immutable authority / approvals / budgets / effect identity"]
    POLICY --> ADAPTER["Capability-qualified Pi / ACP / native adapters"]
    ADAPTER --> DEVICE["Desktop or VPS local_device executor"]
    DEVICE --> OUT[("Retained job outcome / receipts / artifacts")]
    OUT --> PUB["Revalidate audience and resource authority"]
    PUB --> LOG
    WS["Workspace-owned persona / memory / accounts / projects"] -->|"Only explicit authorized scope"| POLICY
    MEM["Optional Cortana / other provider / none"] -->|"Bounded authorized context"| CTX
```

### Target P2. Cross-workspace group isolation

Owning documents: Adea TDD and Security & Trust Model. Conversation membership is not workspace membership. Shared output is an authorized disclosure; private tool results and memory are not pooled.

```mermaid
flowchart LR
    GROUP[("One shared group transcript and audience")]
    GROUP --> A["Agent A context for this group"]
    GROUP --> B["Agent B context for this group"]
    WA["Workspace A memory / tools / jobs"] -->|"A-scoped grants"| A
    WB["Workspace B memory / tools / jobs"] -->|"B-scoped grants"| B
    A --> PA["Audience and artifact publication check"]
    B --> PB["Audience and artifact publication check"]
    PA --> GROUP
    PB --> GROUP
    TURN["Addressed durable turns / causal IDs / bounded hops"] --> A
    TURN --> B
    NOTE["Agent replies do not broadcast-trigger all Agents"]
```

### Target P3. Job recovery

Owning documents: Control Plane TDD, Execution Consistency, Evaluation Plan. Durable result handling survives lead-turn abort.

```mermaid
flowchart TB
    ADMIT["Idempotent authorized admission"] --> RECEIPT[("Job / attempt / accepted authority")]
    RECEIPT --> EXEC["Qualified executor; pre-effect policy"]
    EXEC --> APPROVAL{"Exact current approval where required"}
    APPROVAL -->|"Approved"| EFFECT["Stable effect key and destination operation"]
    APPROVAL -->|"Pending / expired / revoked"| WAIT["Durable waiting or blocked state"]
    EFFECT --> CERTAIN{"Outcome known?"}
    CERTAIN -->|"Yes"| RESULT[("Retained receipt and outcome")]
    CERTAIN -->|"No"| RECON["Reconcile; no blind duplicate effect"]
    RECON --> RESULT
    RESULT --> OUTBOX["Deduplicated authorized publication"]
```
