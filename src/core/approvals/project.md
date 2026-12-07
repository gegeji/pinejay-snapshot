## Approvals module

Admin-gated approval flow for agent self-modification. Lives in
`src/core/approvals/`.

### Flow

**Agent-initiated (DB-backed, fire-and-forget).** The container writes a
`system`-kind outbound row with one of two actions — `install_packages`,
`add_mcp_server`. The module's delivery-action handlers
validate, route to the right approver's DM, and persist a `pending_approvals`
row. When the admin clicks a button, the registered response handler applies
the change (config update → image rebuild if needed → container kill) and
notifies the agent via system chat.

### Wiring

- **Delivery actions:** `install_packages`, `add_mcp_server` via
  an exported `DeliveryActionContribution`.
- **Response handler:** claims `pending_approvals` rows and dispatches to the
  handler registered for the row's `action`.

### Tables

`pending_approvals` is created by
`module-approvals-pending-approvals.ts`. Some columns are historical
compatibility fields from the removed credential-approval flow; keep them so
existing DBs migrate without a table rewrite.

### Host Integration

Feature modules import the narrow functions and types in `primitive.ts` to
create cards, notify agents, and install approval callbacks. The host imports
`index.ts` to install the one response handler that consumes button replies.
The primitive also depends on host-side infrastructure:

- user-role queries from `modules/permissions/` to choose eligible approvers;
- logical-channel and messaging-group queries to find a deliverable target;
- `getDeliveryAdapter()` and `writeSystemChat()` to send the card and notify
  the requesting session.

`pickApprover()` and `pickApprovalDelivery()` are implemented here and exposed
to the permissions module through their own two-symbol architecture interface;
there is no separate `access` or `request-approval.ts` owner.

Removing the `approvals` extension's response handlers stops button replies
from being claimed while delivery handlers can still create approval cards. Removing the
directory itself also breaks every feature that imports the primitive and
therefore fails compilation. A real removal must first migrate or remove all
declared consumers and delivery producers; it cannot be performed by deleting
one side-effect import.
