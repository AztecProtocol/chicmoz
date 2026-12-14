# Chicmoz - [aztecscan.xyz](https://aztecscan.xyz)

## running locally

Requirements:

- [minikube](https://minikube.sigs.k8s.io/docs/start/)
- [skaffold](https://skaffold.dev/docs/install/)
- [helm](https://helm.sh/docs/intro/install/)
- [yarn](https://yarnpkg.com/getting-started/install)

**terminal 1:**

```sh
minikube start --kubernetes-version=v1.25.3 --cpus max --memory max && skaffold run -f k8s/local/skaffold.default.yaml
```

Local Postgres runs version 15 and keeps its data on the `data-postgresql-0` volume claim. If it fails to start because that claim holds data from an earlier local setup or another Postgres major version, `kubectl -n chicmoz delete statefulset postgresql && kubectl -n chicmoz delete pvc data-postgresql-0` followed by your `skaffold run -f ...` command starts it empty, erasing every local database.

**terminal 2:**

⚠️ _will ask for your password in order to port forward_

```sh
# It will end with keeping the terminal open for the tunnel.
./scripts/miscellaneous.sh
```

Now you can access the explorer at <http://sandbox.chicmoz.localhost> and also...

- API: <http://api.sandbox.chicmoz.localhost>
- index of API: <http://api.sandbox.chicmoz.localhost/v1/dev-api-key/l2/index>

### Different Aztec-setups

#### Option 0 - default

Default settings is to set up a sandbox in the local cluster.

#### Option 1 - connect to your already running sandbox or to public devnet

⚠️ _Make sure you have .chicmoz.env file in the root_

## Pro tip

### 1

if you run the explorer with `skaffold run -f k8s/local/skaffold.sandbox_no_ui.yaml` you can run the explorer-ui-v2 locally for even faster frontend development:

```
yarn build:packages
cd /services/explorer-ui-v2
yarn
yarn build
yarn dev
```

You can also keep the backend stack on another machine and tunnel the sandbox gateway over SSH.

Run the backend machine as usual:

```sh
skaffold run --filename k8s/local/skaffold.sandbox_no_ui.yaml
./scripts/miscellaneous.sh
```

Then, on the UI machine, forward a local port to the backend machine's current gateway NodePort and keep using the existing sandbox hostname locally:

```sh
ssh -N -L 8080:<remote-minikube-ip>:<remote-gateway-nodeport> <remote-host>
```

You can discover those values on the backend machine with:

```sh
minikube ip
kubectl get svc -n envoy-gateway-system -o wide
```

```sh
VITE_L2_NETWORK_ID=SANDBOX \
VITE_API_KEY=dev-api-key \
VITE_API_URL=http://api.sandbox.chicmoz.localhost:8080/v1 \
yarn dev
```

If websocket forwarding is not set up yet, leave `VITE_WS_URL` unset.

## Code Overview

### services/aztec-listener

The `aztec-listener` service is responsible for monitoring an Aztec network node and publishing events to Kafka topics. It acts as a bridge between the Aztec blockchain and the rest of the Chicmoz system.

**Key Features:**

- Connects to an Aztec network node to track blockchain state
- Polls for new blocks (both proposed and proven blocks)
- Detects pending transactions and publishes them to Kafka
- Monitors chain information and health
- Uses a database to track processed block heights and ensure consistent data handling
- Handles chain reorganizations gracefully

**Components:**

- **Block Poller**: Periodically checks for new blocks (both proposed and proven)
- **Transaction Poller**: Monitors for pending transactions
- **Chain Info Poller**: Fetches network status information
- **Message Bus**: Publishes events to Kafka topics for other services to consume

**Event Types Published:**

- Block events (new proposed/proven blocks)
- Pending transaction events
- Chain information events
- Node error events

### services/ethereum-listener

The `ethereum-listener` service monitors the Ethereum blockchain for events related to the Aztec network and publishes them to Kafka topics. It serves as a critical bridge between Ethereum (L1) and the Aztec ecosystem.

**Key Features:**

- Connects to an Ethereum node over HTTP JSON-RPC
- Watches for Aztec-related contract events on Ethereum
- Monitors L1 contract events that affect L2 state
- Maintains a record of processed L1 block heights
- Handles chain reorganizations on Ethereum

**Components:**

- **Events Watcher**: Subscribes to contract events on Ethereum
- **Contract Callbacks**: Processes specific events from Rollup contracts
- **Message Bus**: Publishes events to Kafka topics
- **Database Controllers**: Tracks heights and contract addresses

**Event Types Published:**

- L1 rollup contract events
- L2 validator status updates
- Chain connection status

### services/explorer-api

The `explorer-api` service provides a RESTful API for querying blockchain data. It consumes events from Kafka, processes them, and makes the data available through structured endpoints.

**Key Features:**

- Consumes events from both Ethereum and Aztec listeners
- Maintains a comprehensive database of blockchain state
- Provides RESTful API endpoints for querying data
- Supports advanced search capabilities
- Handles database schema migrations

**Components:**

- **HTTP Server**: Express-based API server with OpenAPI documentation
- **Database Controllers**: Logic for storing and retrieving different types of data
- **Event Handlers**: Process incoming events from Kafka
- **Schema Definitions**: Define the database structure and relationships

**Key Endpoints:**

- Block information
- Transaction details
- Contract classes and instances
- Chain statistics

### services/explorer-ui-v2

The `explorer-ui-v2` service provides a web interface for users to explore the Aztec blockchain data. It's a React-based frontend that communicates with the explorer-api.

**Key Features:**

- Rich, interactive UI for exploring blockchain data
- Real-time updates of new blocks and transactions
- Details views for blocks, transactions, and contracts
- Responsive design for mobile and desktop

**Components:**

- **React Frontend**: Modern React application with TypeScript
- **API Clients**: Type-safe clients for accessing explorer-api
- **UI Components**: Reusable components for displaying blockchain data
- **State Management**: Hooks and context for managing application state

### services/websocket-event-publisher

The `websocket-event-publisher` enables real-time updates to the UI by forwarding events from Kafka to connected clients via WebSockets.

**Key Features:**

- Connects to Kafka to consume relevant events
- Maintains WebSocket connections with clients
- Forwards events to subscribed clients in real-time
- Supports filtering events by type and content

**Components:**

- **WebSocket Server**: Manages client connections
- **Event Handler**: Processes events from Kafka and forwards to clients
- **Message Bus Client**: Subscribes to relevant Kafka topics

### services/event-cannon

The `event-cannon` is a testing utility that generates blockchain activity for development and testing purposes.

**Key Features:**

- Deploys test contracts to Aztec
- Executes transactions to generate blockchain activity
- Creates various scenarios for testing different parts of the system
- Configurable to simulate different types of activity

**Components:**

- **Scenario Runners**: Code to execute different test scenarios
- **Contract Artifacts**: Test contracts for deployment
- **PXE Integration**: Connects to the Private eXecution Environment

## Common Architecture Patterns

Based on the project structure, the Chicmoz services share several common architectural patterns:

1. **Microservice Design**: Each service is self-contained with its own:

   - Dockerfile for containerization
   - Database migrations
   - Configuration files
   - Kubernetes deployment manifests

2. **Consistent Directory Structure**:

   - `src/` - Source code
   - `src/svcs/` - Service implementations
   - `src/events/` - Event handlers (emitted and received)
   - `migrations/` - Database schema migrations

3. **Message-Driven Architecture**:

   - Services communicate through Kafka events
   - Clear separation between event producers and consumers
   - Well-defined event schemas

4. **Kubernetes Deployment**:

   - Extensive Kubernetes configuration
   - Environment-specific settings (sandbox, testnet, production)
   - Skaffold-based deployment pipeline

5. **TypeScript-Based Stack**:
   - Modern TypeScript codebase
   - Strong typing and interfaces
   - Consistent coding patterns across services

Services are designed to fulfill specific roles in the blockchain data pipeline:

- **Listeners** (aztec-listener, ethereum-listener): Watch blockchains and publish events
- **Processors** (explorer-api): Consume events and transform data
- **UI** (explorer-ui-v2): Present data to users
- **Infrastructure** (websocket-event-publisher): Support real-time updates

This architecture enables scalable processing of blockchain data and provides a robust platform for building blockchain explorer and analytics applications.

## Architecture Diagram

Below is a textual description of the system architecture.

```mermaid
graph TD
    subgraph "Data Sources"
        AztecNode[Aztec Node]
        EthNode[Ethereum Node]
    end

    subgraph "Listeners"
        AL[aztec-listener]
        EL[ethereum-listener]
    end

    subgraph "Kafka"
        KafkaTopics[Kafka Topics]
    end

    subgraph "Data Processing"
        EA[explorer-api]
        DB[(PostgreSQL)]
    end

    subgraph "Client Interfaces"
        WEP[websocket-event-publisher]
        UI[explorer-ui-v2]
        REST[REST API]
    end

    AztecNode --> AL
    EthNode --> EL
    AL --> KafkaTopics
    EL --> KafkaTopics
    KafkaTopics --> EA
    EA <--> DB
    KafkaTopics --> WEP
    WEP --> UI
    EA --> REST
    UI <-- HTTP --> REST

    subgraph "Testing & Development"
        EC[event-cannon]
        EC --> AztecNode
    end
```

The architecture follows an event-driven pattern:

1. **Data Collection Layer**:

   - `aztec-listener` polls the Aztec node for new blocks, transactions, and chain info
   - `ethereum-listener` monitors Ethereum contracts related to Aztec

2. **Event Transport Layer**:

   - Kafka serves as the central message bus
   - All events are published to specific topics based on event type

3. **Data Processing Layer**:

   - `explorer-api` consumes events from Kafka
   - Processes and stores data in PostgreSQL
   - Provides a REST API for data access

4. **Presentation Layer**:

   - `websocket-event-publisher` forwards real-time events to clients
   - `explorer-ui-v2` provides a user interface
   - REST API endpoints for programmatic access

5. **Testing & Development**:
   - `event-cannon` generates test transactions and contract deployments

## Service Configuration Documentation

### aztec-listener Configuration

| Environment Variable                       | Description                                 | Default Value                    |
| ------------------------------------------ | ------------------------------------------- | -------------------------------- |
| `AZTEC_RPC_URL`                            | URL of the Aztec node                       | `http://aztec-sandbox-node:8081` |
| `BLOCK_POLL_INTERVAL_MS`                   | Polling interval for blocks in milliseconds | `500`                            |
| `AZTEC_LISTEN_FOR_PENDING_TXS`             | Whether to listen for pending transactions  | `true`                           |
| `AZTEC_LISTEN_FOR_CHAIN_INFO`              | Whether to listen for chain info updates    | `true`                           |
| `AZTEC_DISABLE_LISTEN_FOR_PROPOSED_BLOCKS` | Disable listening for proposed blocks       | `false`                          |
| `AZTEC_DISABLE_LISTEN_FOR_PROVEN_BLOCKS`   | Disable listening for proven blocks         | `false`                          |
| `AZTEC_ENABLE_FULL_SWEEP_CATCHUP`          | Enable manual full-chain sweep catchup      | `false`                          |
| `L2_NETWORK_ID`                            | Identifier for the L2 network               | Required                         |

### ethereum-listener Configuration

| Environment Variable        | Description                                                                                 | Default Value                     |
| --------------------------- | ------------------------------------------------------------------------------------------- | --------------------------------- |
| `ETHEREUM_HTTP_RPC_URL`     | HTTP URL of the Ethereum node                                                               | `http://anvil-ethereum-node:8545` |
| `ETHEREUM_HTTP_RPC_HEADERS` | Optional headers for the HTTP URL (below)                                                   | Not set                           |
| `L1_LIVE_POLL_INTERVAL_MS`  | Pause between live L1 polls once caught up, in milliseconds: an integer from 1000 to 600000 | `12000`                           |
| `BLOCK_POLL_INTERVAL_MS`    | Not used by the listener                                                                    | `5000`                            |
| `LISTEN_FOR_BLOCKS`         | Not used by the listener                                                                    | `false`                           |
| `LISTENER_DISABLED`         | Not used by the listener                                                                    | `false`                           |
| `L2_NETWORK_ID`             | Identifier for the L2 network                                                               | Required                          |

`ETHEREUM_HTTP_RPC_HEADERS` maps up to 8 header names to values, for example
`{"x-api-key":"<key>"}`; `{}` is the same as not setting it. Names must be
HTTP tokens, may not be one that Node's fetch or the client controls (`Host`,
`Content-Type`, `Content-Length`, `Connection`, `Transfer-Encoding`, `Expect`,
`Upgrade`, `Keep-Alive`, `Sec-Fetch-Mode`, `__proto__`), nor repeat another
name in a different case. Values must be non-empty printable ASCII, with no
leading or trailing whitespace. The service refuses to start on an invalid
value, without printing it. The headers go to `ETHEREUM_HTTP_RPC_URL` only,
never to the backup endpoint `ETHEREUM_ALCHEMY_HTTP_URL`; a redirect from either
endpoint fails the request instead of being followed; with an `http://` URL the
service warns at start that the headers travel unencrypted. A value of 9 or
more characters is redacted from log lines and errors whole (as written,
JSON-escaped or URL-encoded), and each of its space-separated parts of 9 or
more characters is redacted as written only. A shorter value is sent but not
redacted (the start warning counts them), and a shorter part of a longer value,
such as a 6-character token after `Bearer `, is redacted only as part of the
whole value.

`ETHEREUM_WS_RPC_URL` is no longer read: live L1 events come over
`ETHEREUM_HTTP_RPC_URL`. When it has a non-empty value, the service logs one
warning that names the variable, never its value.

### explorer-api Configuration

| Environment Variable                   | Description                                                                                        | Default Value |
| -------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------- |
| `PORT`                                 | Port to run the HTTP server on                                                                     | `8000`        |
| `CORS_ORIGIN`                          | CORS allowed origins                                                                               | `*`           |
| `API_VERSION`                          | API version for endpoints                                                                          | `v1`          |
| `L2_NETWORK_ID`                        | Identifier for the L2 network                                                                      | Required      |
| `API_KEYS`                             | Comma-separated list of valid API keys                                                             | `dev-api-key` |
| `THROTTLE_LIMIT`                       | Rate limit for API calls                                                                           | `100`         |
| `THROTTLE_TTL`                         | Rate limit time window in seconds                                                                  | `60`          |
| `CHECKPOINT_FILL_STATEMENT_TIMEOUT_MS` | Statement timeout in milliseconds of the start-up checkpoint fill, which runs under the chain lock | `60000`       |
| `CLIENT_ADDRESS_HEADER`                | Header in which the edge in front of the API writes each client's address (see below)              | Unset         |
| `CLIENT_ADDRESS_HEADER_FORMAT`         | How that header writes it: `ip` or `ip:port`; set together with `CLIENT_ADDRESS_HEADER`            | Unset         |
| `CLIENT_ADDRESS_DIGEST_KEY`            | Secret of at least 32 characters that client addresses are digested under (see below)              | Unset         |
| `SOURCE_VERIFICATION_DEADLINE_MINUTES` | Age, 10 to 43200, at which an unfinished source verification request fails (see below)             | `180`         |

#### Source verification requests per client

Each client may have 3 unfinished source verification requests; a fourth is
answered 429. A client is one IPv4 address, or one IPv6 /64. The limit is
per address, so clients behind one NAT share it.

Behind a reverse proxy or CDN the connection's address is the proxy's, so
every client shares one limit. Set `CLIENT_ADDRESS_HEADER` to the header in
which the edge writes the client's address, and `CLIENT_ADDRESS_HEADER_FORMAT`
to `ip` (the address alone; IPv6 may be bracketed) or `ip:port` (a port is
required and ignored; IPv6 may be bracketed, or bare with `:port` appended).
The API trusts that header as it arrives, so before setting them make sure
that:

- infrastructure the operator controls sets the header on every request, once,
  replacing any value the client sent, and keeps the client's real address
  (no substitute IPv4 for IPv6 clients);
- clients cannot reach the API without passing that infrastructure, and
  internal callers that do (such as `event-cannon`) send the header too;
- the format matches what the edge really sends, checked on one IPv4 and one
  IPv6 request.

With the header configured, a request whose header is absent, repeated or not
one address in that format is refused with 400. `X-Forwarded-For` and
`Forwarded` are refused at start-up: they hold lists.

The API counts each client under an HMAC-SHA-256 digest of its address,
keyed with `CLIENT_ADDRESS_DIGEST_KEY`, and stores the digest, never the
address. Each start clears the addresses earlier releases stored before it.
Set the key to a secret of at least 32 characters (`openssl rand -base64 32`),
the same on every replica, before or together with the header settings: with
the header set and no key, the API refuses to start. Without a key, each
process draws its own at start, so each replica counts apart and a restart
starts every count again; changing the key does the same.

A request that has no result `SOURCE_VERIFICATION_DEADLINE_MINUTES` after it
was made stops counting toward its client's limit, and its status reads
`FAILED` with failure stage `TIMEOUT`. A result not recorded by 10 seconds
before the deadline is dropped; the client submits again. The compile itself
is not cancelled. Keep the deadline above the longest a compile can take to
report its result: with the compiler orchestrator's defaults that is about
2 × `JOB_TIMEOUT_SECONDS` + 116 minutes, plus waits behind other finished
jobs, so raise the deadline with `JOB_TIMEOUT_SECONDS`. The deadline applies
to every unfinished request, earlier ones included: raising it makes requests
that read as timed out unfinished again, and lowering it ends requests that
are still running. Ages are measured on the database's clock in the API's
session time zone, which must be one zone without daylight saving time, such
as UTC (Postgres takes its default from the host at `initdb`).

### compiler-orchestrator Configuration

| Environment Variable        | Description                                                                                  | Default Value |
| --------------------------- | -------------------------------------------------------------------------------------------- | ------------- |
| `JOB_QUEUE_TIMEOUT_SECONDS` | AWS Batch backend only: how long in all a compile job may wait to run before it is cancelled | `1800`        |

On the AWS Batch backend the orchestrator calls Batch's `CancelJob` on its own
jobs, so its role must allow `batch:CancelJob`. A job is cancelled once the
time since its submission that no attempt spent running, starting and the time
between attempts included, reaches `JOB_QUEUE_TIMEOUT_SECONDS`, and only while
it still waits (`SUBMITTED`, `PENDING` or `RUNNABLE`): a job that has started is
never stopped. Its request then fails at stage `INTERNAL`, saying how long the
job waited. Without the permission, jobs wait as before and the orchestrator
logs a warning at most every 5 minutes. A job that stays in `STARTING` is not
cancelled and Batch's own timeout does not count that time, so it is left to
Batch and to explorer-api's `SOURCE_VERIFICATION_DEADLINE_MINUTES`. Each job's
result upload URL lives at most 2 × `JOB_TIMEOUT_SECONDS` + 60 minutes from
launch: a job that waits nearly that long can no longer upload its result, and
fails as internal. The Kubernetes backend is unaffected: a job's
`activeDeadlineSeconds` (`JOB_TIMEOUT_SECONDS`) already counts a pod waiting to
be scheduled.

Each write a launch makes has a 30-second deadline. On AWS Batch, the
orchestrator sends a `SubmitJob` again only when Batch did not accept it
(throttled, or the connection refused). One that ends with no answer that shows
whether Batch accepted it is never sent again: the orchestrator looks for the
job under its name about 5, 15 and 30 seconds later (`ListJobs` and
`DescribeJobs`, which restart recovery already uses) and tracks it if found.
Otherwise the request fails at stage `INTERNAL`; a job Batch accepted but had
not listed by then still runs, untracked. On Kubernetes, a create whose answer
is lost is sent once more, and a Job of that name that the same launch created
counts as created.

### websocket-event-publisher Configuration

| Environment Variable    | Description                             | Default Value |
| ----------------------- | --------------------------------------- | ------------- |
| `WS_PORT`               | Port to run the WebSocket server on     | `8080`        |
| `L2_NETWORK_ID`         | Identifier for the L2 network           | Required      |
| `MAX_CONNECTIONS`       | Maximum number of WebSocket connections | `1000`        |
| `HEARTBEAT_INTERVAL_MS` | Interval for sending heartbeat messages | `30000`       |

### explorer-ui-v2 Configuration

| Environment Variable             | Description                              | Default Value |
| -------------------------------- | ---------------------------------------- | ------------- |
| `VITE_API_URL`                   | URL of the explorer-api service          | `/api`        |
| `VITE_WS_URL`                    | URL of the WebSocket service             | `/ws`         |
| `VITE_NETWORK_NAME`              | Human-readable network name              | `Sandbox`     |
| `VITE_L2_NETWORK_ID`             | Identifier for the L2 network            | Required      |
| `VITE_CHICMOZ_V5_RETIRED_NOTICE` | Exactly `true` shows the Alpha V5 notice | Unset         |

## Common Development Workflows

### Adding a New Event Type

1. **Define the Event Schema**:

   - Add the new event type to `@chicmoz-pkg/message-registry`
   - Define the event payload structure and validation

2. **Update the Listener**:

   - Implement logic to detect the new event in the appropriate listener service
   - Create an emitter function in the events/emitted directory

3. **Implement the Consumer**:

   - Add a handler in explorer-api to process the new event
   - Update database schema if needed to store new data

4. **Update the WebSocket Publisher**:

   - Add the event to the list of events forwarded to clients
   - Implement any filtering logic needed

5. **Update the UI**:
   - Add components to display the new event data
   - Update API clients to fetch the new data

### Creating a New API Endpoint

1. **Define the Route**:

   - Add a new route in `explorer-api/src/svcs/http-server/routes`
   - Define validation for request parameters

2. **Implement the Controller**:

   - Create a controller function that handles the request
   - Add any necessary database queries or business logic

3. **Add Database Methods**:

   - Implement data access methods in the appropriate database controller
   - Ensure proper error handling and validation

4. **Update OpenAPI Spec**:

   - Add the new endpoint to the OpenAPI specification
   - Document request/response formats

5. **Create Tests**:
   - Add unit tests for the new endpoint
   - Test edge cases and error conditions

### Creating a New UI View

1. **Design the Component**:

   - Create new React components in the explorer-ui-v2 service
   - Define the component's props and state

2. **Add API Hooks**:

   - Create API hooks to fetch required data
   - Handle loading, error, and success states

3. **Add Routing**:

   - Update the routing configuration to include the new view
   - Set up any required route parameters

4. **Implement Real-time Updates**:

   - Subscribe to relevant WebSocket events
   - Update the UI when new data arrives

5. **Add Tests**:
   - Create tests for the new components
   - Test interaction and rendering

## API Documentation

The explorer-api service provides a RESTful API for accessing blockchain data. Below are the key endpoints:

### Blocks

#### `GET /api/v1/{apiKey}/l2/blocks`

Get a list of blocks with pagination.

**Query Parameters**:

- `page`: Page number (default: 1)
- `limit`: Items per page (default: 10)
- `sort`: Sort direction (asc/desc)
- `status`: Filter by product-facing native block status (`proposed`, `checkpointed`, `proven`, `finalized`, `unknown`, `orphaned`) where supported.

**Response**:

```json
{
  "blocks": [
    {
      "number": 123,
      "hash": "0x...",
      "timestamp": "2023-01-01T00:00:00Z",
      "transactionCount": 5,
      "nativeStatus": "proven"
    }
  ],
  "pagination": {
    "total": 1000,
    "page": 1,
    "limit": 10
  }
}
```

#### `GET /api/v1/{apiKey}/l2/blocks/{blockNumber}`

Get details of a specific block.

**Path Parameters**:

- `blockNumber`: Block number

**Response**:

```json
{
  "header": {
    "blockNumber": 123,
    "blockHash": "0x...",
    "timestamp": "2023-01-01T00:00:00Z",
    "parentHash": "0x..."
  },
  "body": {
    "transactionHashes": ["0x...", "0x..."],
    "version": "1.0.0"
  },
  "nativeStatus": "proven",
  "l1Data": {
    "rollupContractAddress": "0x...",
    "l1BlockNumber": 12345
  }
}
```

#### Native L2 status fields

Block responses may include `nativeStatus`, the product-facing Aztec-native display status derived from `AztecNode.getL2Tips()` snapshots. Use this for UI and consumer-facing status labels.

Native status values:

- `proposed`: block is at or below the latest proposed tip.
- `checkpointed`: block is at or below the latest checkpointed tip.
- `proven`: block is at or below the latest proven tip.
- `finalized`: block is at or below the latest finalized tip. On Aztec v4 this may currently be equal to `proven` upstream.
- `unknown`: tips are missing, stale/degraded, the block is orphaned, or the block is above the proposed tip.

#### `GET /api/v1/{apiKey}/l2/tips`

Get the latest Aztec-native L2 tips observed by `aztec-listener` and stored by `explorer-api`.

**Response**:

```json
{
  "tips": {
    "proposed": { "number": 123, "hash": "0x..." },
    "checkpointed": {
      "block": { "number": 120, "hash": "0x..." },
      "checkpoint": { "number": 12, "hash": "0x..." }
    },
    "proven": {
      "block": { "number": 118, "hash": "0x..." },
      "checkpoint": { "number": 11, "hash": "0x..." }
    },
    "finalized": {
      "block": { "number": 118, "hash": "0x..." },
      "checkpoint": { "number": 11, "hash": "0x..." }
    }
  },
  "observedAt": 1710000000000,
  "stale": false,
  "stalenessMs": 1500,
  "staleAfterMs": 60000,
  "degraded": false,
  "source": { "rpcNodeName": "aztec-rpc-1" }
}
```

### Checkpoints

#### `GET /api/v1/{apiKey}/l2/checkpoints`

Get a page of checkpoints of the current rollup version, highest number first.

**Query Parameters**:

- `from`: Highest checkpoint number to return, inclusive (default: the newest; at most 9223372036854775807)
- `limit`: Items per page (default: 20, 1 to 50)

**Response**:

```json
[
  {
    "checkpointNumber": "33600",
    "slot": 33877,
    "epoch": 1058,
    "status": "finalized",
    "firstBlock": "46972",
    "lastBlock": "46977",
    "blockCount": 6,
    "archiveRoot": "0x...",
    "proposedOnL1": {
      "l1BlockNumber": "12169706",
      "l1BlockHash": "0x...",
      "l1BlockTimestamp": 1795107396000,
      "l1TransactionHash": "0x...",
      "l1ContractAddress": "0x...",
      "isFinalized": true
    }
  }
]
```

#### `GET /api/v1/{apiKey}/l2/checkpoints/{checkpointNumber}`

Get a checkpoint by number: a list entry's fields, plus its blocks, the finalized proofs that cover it and the other proposals of its number. 404 when no stored canonical block of the current rollup version carries the number.

**Path Parameters**:

- `checkpointNumber`: Checkpoint number (at most 9223372036854775807)

**Response** (list entry fields omitted, one of its six blocks shown):

```json
{
  "checkpointNumber": "33600",
  "blocks": [
    {
      "height": "46972",
      "hash": "0x...",
      "indexWithinCheckpoint": 0,
      "txCount": 0,
      "timestamp": 1795107396000
    }
  ],
  "proofs": [
    {
      "proverId": "0x...",
      "lastCheckpointNumber": "33608",
      "l1BlockNumber": "12169799",
      "l1BlockHash": "0x...",
      "l1BlockTimestamp": 1795108524000,
      "l1TransactionHash": "0x...",
      "isFinalized": true
    }
  ],
  "otherProposals": []
}
```

### Epochs

An epoch is `epochDuration` consecutive slots of the current rollup: epoch e starts at slot e × `epochDuration`. Its checkpoints are those whose own response gives it as `epoch`, and its proofs are those its lowest checkpoint proposed on L1 lists. No epoch is listed while the rollup's epoch length is not stored.

#### `GET /api/v1/{apiKey}/l2/epochs`

Get a page of epochs that hold a stored canonical block with a checkpoint number, highest number first.

**Query Parameters**:

- `from`: Highest epoch number to return, inclusive (default: the newest; at most 9223372036854775807)
- `limit`: Items per page (default: 10, 1 to 12)

**Response**:

```json
[
  {
    "epochNumber": 1058,
    "epochDuration": 32,
    "firstSlot": 33856,
    "lastSlot": 33887,
    "ended": true,
    "status": "finalized",
    "firstCheckpoint": "33600",
    "lastCheckpoint": "33600",
    "checkpointCount": 1,
    "firstBlock": "46972",
    "lastBlock": "46977",
    "blockCount": 6,
    "txCount": 6,
    "firstBlockTimestamp": 1795107396000,
    "lastBlockTimestamp": 1795107396000,
    "proofs": [
      {
        "proverId": "0x...",
        "lastCheckpointNumber": "33608",
        "l1BlockNumber": "12169799",
        "l1BlockHash": "0x...",
        "l1BlockTimestamp": 1795108524000,
        "l1TransactionHash": "0x...",
        "isFinalized": true
      }
    ]
  }
]
```

#### `GET /api/v1/{apiKey}/l2/epochs/{epochNumber}`

Get an epoch by number: a list entry's fields, plus its checkpoints (at most 32, lowest number first) as the checkpoint list gives them. 404 when no stored canonical block of the current rollup version in its slots carries a checkpoint number, or the epoch length is not stored.

**Path Parameters**:

- `epochNumber`: Epoch number (at most 9223372036854775807)

**Response** (list entry fields omitted):

```json
{
  "epochNumber": 1058,
  "checkpoints": [
    {
      "checkpointNumber": "33600",
      "slot": 33877,
      "epoch": 1058,
      "status": "finalized",
      "firstBlock": "46972",
      "lastBlock": "46977",
      "blockCount": 6,
      "archiveRoot": "0x...",
      "proposedOnL1": {
        "l1BlockNumber": "12169706",
        "l1BlockHash": "0x...",
        "l1BlockTimestamp": 1795107396000,
        "l1TransactionHash": "0x...",
        "l1ContractAddress": "0x...",
        "isFinalized": true
      }
    }
  ]
}
```

### Transactions

#### `GET /api/v1/{apiKey}/l2/txs`

Get a list of transactions with pagination.

**Query Parameters**:

- `page`: Page number (default: 1)
- `limit`: Items per page (default: 10)
- `sort`: Sort direction (asc/desc)
- `blockNumber`: Filter by block number

**Response**:

```json
{
  "transactions": [
    {
      "hash": "0x...",
      "blockNumber": 123,
      "timestamp": "2023-01-01T00:00:00Z",
      "contractAddress": "0x...",
      "functionName": "transfer"
    }
  ],
  "pagination": {
    "total": 1000,
    "page": 1,
    "limit": 10
  }
}
```

#### `GET /api/v1/{apiKey}/l2/txs/{txHash}`

Get details of a specific transaction.

**Path Parameters**:

- `txHash`: Transaction hash

**Response**:

```json
{
  "hash": "0x...",
  "blockNumber": 123,
  "timestamp": "2023-01-01T00:00:00Z",
  "contractAddress": "0x...",
  "functionName": "transfer",
  "parameters": {
    "from": "0x...",
    "to": "0x...",
    "amount": "100"
  },
  "status": "COMMITTED"
}
```

### Contracts

#### `GET /api/v1/{apiKey}/l2/contract-classes`

Get a list of contract classes.

**Query Parameters**:

- `page`: Page number (default: 1)
- `limit`: Items per page, an integer from 1 to 100

**Response**:

```json
{
  "contractClasses": [
    {
      "id": "0x...",
      "name": "TokenContract",
      "version": "1.0.0",
      "instanceCount": 5
    }
  ],
  "pagination": {
    "total": 100,
    "page": 1,
    "limit": 10
  }
}
```

#### `GET /api/v1/{apiKey}/l2/contract-instances`

Get a list of contract instances.

**Query Parameters**:

- `page`: Page number (default: 1)
- `limit`: Items per page, an integer from 1 to 100
- `classId`: Filter by contract class ID

**Response**:

```json
{
  "contractInstances": [
    {
      "address": "0x...",
      "classId": "0x...",
      "deploymentTxHash": "0x...",
      "deploymentBlockNumber": 123
    }
  ],
  "pagination": {
    "total": 200,
    "page": 1,
    "limit": 10
  }
}
```

## Kubernetes Configuration Structure

The `k8s` directory contains all Kubernetes configurations for deploying Chicmoz services in various environments. The structure follows a clear organization pattern that separates environments and services.

### Directory Organization

The k8s directory is divided into two main subdirectories:

- **local/**: Configurations for local development environments
- **production/**: Legacy Kubernetes manifests from the previous hosting setup (reference only; see Production Deployment below)

Within each environment directory, you'll find:

1. **Service-specific directories**: Each service has its own directory containing:

   - `deployment.yaml`: Defines the Kubernetes Deployment
   - `service.yaml`: Defines the Kubernetes Service
   - `ingress.yaml` (when applicable): Defines ingress rules
   - `postgres-config.yaml` (for services with databases): Database configuration

2. **Environment variations**: Some services have configurations for different networks:

   - `local_devnet/`: For connecting to a local devnet
   - `remote_devnet/`: For connecting to a remote devnet
   - `sandbox/`: For the Aztec sandbox environment
   - `testnet/`: For the Aztec testnet environment

3. **Common configurations**: Shared configurations in the `common/` directory:
   - `namespace.yaml`: Namespace definitions
   - `skaffold.base.yaml`: Base Skaffold configuration
   - `skaffold.infra.yaml`: Infrastructure components

### Skaffold Configuration

The project uses Skaffold extensively for deployment orchestration. Multiple Skaffold configuration files exist for different deployment scenarios:

- **skaffold.default.yaml**: Standard development setup with all services
- **skaffold.no_ui.yaml**: Backend-only deployment (useful when developing the UI locally)
- **skaffold.deluxe.yaml**: Full deployment with additional monitoring tools
- **Service-specific files**: Like `skaffold.only_aztec-listener.yaml` for deploying individual services

### Key Configuration Patterns

Several patterns are consistent throughout the Kubernetes configurations:

1. **Resource Management**:

   - Each deployment specifies CPU and memory requests/limits
   - Critical services have higher resource allocations

2. **Configuration Management**:

   - Environment variables loaded from ConfigMaps
   - Secrets managed consistently
   - Common patterns for database connections

3. **Network Configuration**:

   - Services exposed through consistent port naming
   - Ingress configurations with TLS where appropriate
   - Internal service communication through Kubernetes DNS

4. **Storage**:
   - Persistent storage for databases
   - Temporary storage for processing

The Kubernetes configurations are designed to be modular, allowing deployment of the entire stack or individual components as needed.

## Kubernetes Deployment Guide

The Chicmoz project is designed to be deployed on Kubernetes, with different configurations for development, testing, and production environments.

### Local Development

For local development, use the provided Skaffold configurations:

```sh
# Basic setup with all services
skaffold run -f k8s/local/skaffold.default.yaml

# Setup without UI (for frontend development)
skaffold run -f k8s/local/skaffold.sandbox_no_ui.yaml

# Full setup with additional monitoring tools
skaffold run -f k8s/local/skaffold.deluxe.yaml

# Only specific services
skaffold run -f k8s/local/skaffold.only_aztec-listener.yaml
```

### Production Deployment

Production (aztecscan.xyz) is operated by the Aztec Foundation on AWS. The
infrastructure, image builds, and deploy pipeline live in the
[foundation-iac](https://github.com/AztecProtocol/foundation-iac) repository
(`aztecscan.xyz/`), which pins a commit of this repository and builds every
service image from it. The `k8s/production` manifests here are retained for
reference only and are not used by that pipeline.

### Monitoring and Observability

The project includes monitoring tools that can be deployed:

1. **Grafana**:

   - Provides dashboards for monitoring services
   - Configured with predefined dashboards in `k8s/local/grafana/dashboards`

2. **Kafka UI**:

   - Allows monitoring Kafka topics and messages
   - Available at `http://kafka-ui.chicmoz.localhost` when deployed

3. **Service Health Checks**:
   - Each service provides health endpoints
   - The explorer-api includes overall system health information

### Scaling Considerations

When deploying to production:

1. **Resource Allocation**:

   - Adjust CPU and memory limits in deployment manifests
   - Consider vertical scaling for database services

2. **High Availability**:

   - Deploy multiple replicas of stateless services
   - Use managed Kafka and PostgreSQL services if available

3. **Data Persistence**:

   - Configure appropriate storage classes for PostgreSQL
   - Implement backup strategies for databases

4. **Network Configuration**:
   - Configure proper ingress rules with TLS
   - Set up appropriate CORS policies

## Shared Packages

The Chicmoz project utilizes several shared packages to promote code reuse and maintain consistency across services. These packages are maintained in the project repository and are used by multiple services.

### @chicmoz-pkg/message-bus

The message-bus package provides a unified interface for interacting with Kafka:

**Key Features:**

- Abstracts Kafka producer and consumer interactions
- Handles serialization and deserialization of messages
- Provides reconnection and error handling logic
- Supports both synchronous and asynchronous publishing

**Usage Example:**

```typescript
import { publishMessage, subscribeTo } from "@chicmoz-pkg/message-bus";

// Publishing a message
await publishMessage("topic-name", { data: "payload" });

// Subscribing to a topic
subscribeTo("topic-name", async (message) => {
  // Handle the message
});
```

### @chicmoz-pkg/message-registry

The message-registry package defines the schema and types for all messages exchanged via Kafka:

**Key Features:**

- Defines event types and their payloads
- Provides validation schemas for message data
- Creates type-safe interfaces for events
- Handles topic name generation based on network ID

**Key Components:**

- L1 Message Definitions: Ethereum-related events
- L2 Message Definitions: Aztec-related events
- Common Message Types: Shared between L1 and L2

### @chicmoz-pkg/types

The types package contains shared TypeScript definitions used across services:

**Key Features:**

- Defines common interfaces and types
- Provides zod schemas for runtime validation
- Ensures consistency across services
- Enables better type safety in the codebase

**Key Type Categories:**

- Blockchain Types: Blocks, transactions, hashes
- Network Types: Network IDs, connection information
- Status Types: Finalization statuses, process states
- Configuration Types: Service configurations

### @chicmoz-pkg/microservice-base

The microservice-base package provides common functionality for building microservices:

**Key Features:**

- Standard service lifecycle management
- Health check mechanisms
- Structured logging
- Configuration handling
- Error management

**Service Lifecycle:**

```typescript
import { startMicroservice } from "@chicmoz-pkg/microservice-base";

startMicroservice({
  serviceName: "SERVICE_NAME",
  services: [
    /* service implementations */
  ],
  startCallback: async () => {
    // Additional startup logic
  },
});
```

### Database Integration

Most services use PostgreSQL for data persistence, with a common approach to database access:

**Key Features:**

- Uses Drizzle ORM for type-safe database access
- Consistent migration patterns across services
- Shared schema definitions where appropriate
- Connection pooling and error handling

**Database Access Pattern:**

```typescript
import { db } from "../database";
import { tableSchema } from "../schema";

// Query example
const results = await db.select().from(tableSchema);

// Insert example
await db.insert(tableSchema).values({
  field1: "value1",
  field2: "value2",
});
```

The shared packages significantly reduce code duplication across services while ensuring consistency in implementation patterns. They abstract common concerns like message passing, data persistence, and type safety, allowing service developers to focus on business logic.
