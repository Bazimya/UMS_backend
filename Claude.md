# TASK: Implement the UMS Admin Backend

You are acting as a senior backend engineer and software architect. Your task is to implement the **Admin backend module** for the UMS (Community and Household Management System).

We are currently developing the UMS backend. The frontend is not part of this task.

## 1. Technology stack

The confirmed technologies are:

- Backend: Node.js
- Database: PostgreSQL
- Frontend: React.js (not part of this implementation task)

Before making changes, inspect the existing backend carefully. Identify its framework, folder structure, database access layer or ORM, authentication system, authorization middleware, validation approach, error handling, and existing database conventions.

**Important:** Follow the architecture already established in the repository. Do not introduce a second framework, ORM, authentication system, or unnecessary dependencies.

## 2. Implementation objective

Build a secure and maintainable Admin backend that allows authorized administrators to manage UMS administration, administrative staff, community leaders, approval workflows, and system oversight.

The implementation must also establish a flexible role and permission foundation that will support the future Akagali Leader and Isibo Leader backend modules.

Do not implement the entire UMS system in this task. Focus on the Admin backend and the shared authorization foundations it needs.

## 3. UMS roles and hierarchy

The system has the following roles:

1. Admin
2. Akagali Leader
3. Isibo Leader
4. Household Head
5. Checking Team Staff (under the Admin department)

### Admin
Admin manages the platform and administrative accounts, oversees sensitive operations, and makes authorized administrative decisions.

### Akagali Leader
The Akagali Leader supervises all Isibo units and Isibo Leaders within their Akagali.

An Akagali Leader can perform some of the same operations as an Isibo Leader, but within the wider Akagali jurisdiction. They also have additional supervisory responsibilities.

### Isibo Leader
The Isibo Leader manages and oversees residents, households, and community activities within their Isibo.

### Household Head
Manages their own household/resident account and household members.

### Checking Team Staff
Checking Team Staff are administrative staff with assigned responsibilities such as:

- Candidate verification.
- Voter-account auditing.
- Vote auditing.
- Election monitoring.
- Incident reporting and investigation.

Do not give every staff member unrestricted Admin permissions.

## 4. Admin backend modules

### A. Admin account and authentication management

Implement the necessary backend functionality for:

- Admin authentication using the existing authentication architecture.
- Retrieving the authenticated Admin's profile.
- Updating permitted Admin profile information.
- Managing Admin account status.
- Enforcing role-based permissions.
- Protecting administrative endpoints from unauthorized access.

Do not expose passwords, password hashes, authentication secrets, or sensitive account information through API responses.

### B. Leader account management

Admin must be able to manage Isibo Leader and Akagali Leader accounts.

Implement functionality to:

- Create an Isibo Leader account.
- Create an Akagali Leader account.
- View leader details.
- List leaders with pagination and appropriate filters.
- Update permitted leader account information.
- Activate or deactivate leader accounts through controlled procedures.
- Suspend leader accounts through an approval workflow.
- View the status and history of leader accounts.

Every sensitive action must have a recorded reason.

Do not allow arbitrary deletion of historical records.

### C. Administrative approval workflows

Sensitive administrative actions must have controlled approval procedures.

For example:

**Suspending an Isibo Leader:**

1. Admin submits a suspension request.
2. Admin provides a reason and supporting evidence where applicable.
3. The relevant Akagali Leader receives the request.
4. The Akagali Leader reviews and approves or rejects it.
5. The system records the decision and responsible person.
6. The leader's account status changes according to the approved decision.

Do not assume that every administrative action needs the same approval process.

Create a reusable approval structure that can support other sensitive administrative operations in the future.

Do not allow an unauthorized user to approve their own request where separation of duties is required.

### D. Checking Team management

Admin must be able to manage the Checking Team.

Implement:

- Create checking-team staff accounts.
- View staff members.
- Update staff information.
- Activate and deactivate staff accounts.
- Assign responsibilities.
- Assign a Checking Team Supervisor.
- Manage permissions according to assigned responsibilities.
- View staff activity and investigation records.

The responsibilities should be configurable rather than hardcoded into one unrestricted staff role.

Examples of permissions:

- CANDIDATE_VERIFICATION
- VOTER_AUDIT
- VOTE_AUDIT
- ELECTION_MONITORING
- INCIDENT_REPORTING
- INCIDENT_REVIEW

The supervisor coordinates the team and escalates serious incidents to Senior Admin.

### E. Election administration foundation

UMS will initially support community-level elections.

Admin will eventually need to:

- Create elections.
- Define election opening and closing dates.
- Define eligibility criteria.
- Receive candidate applications.
- Review candidate verification reports.
- Approve or reject candidates.
- Publish approved candidates.
- Monitor election status.
- Review election reports.
- Approve results for official publication.
- Invalidate an election when the results cannot be trusted.

For this task, implement the Admin-side election management foundations and any required database structures or APIs that fit naturally into the existing backend.

Do not invent complex election rules that have not yet been specified.

Important election security requirements:

- A person can vote only once in a particular election.
- Ballot selections must remain secret.
- Voter identity and ballot selection must not be exposed together through ordinary administrative APIs.
- Staff should be able to audit election integrity without discovering an individual's candidate selection.
- Original election records must remain preserved if an election is invalidated.

### F. Incident and investigation management

The Checking Team must be able to report suspicious activities and election-related problems.

Implement a suitable structure for:

- Creating incident reports.
- Recording incident categories.
- Recording descriptions and evidence references.
- Assigning reports to authorized reviewers.
- Updating investigation status.
- Recording investigation findings.
- Escalating incidents to the supervisor or Senior Admin.
- Recording final decisions and corrective actions.

Possible statuses:

- REPORTED
- UNDER_REVIEW
- INVESTIGATING
- ESCALATED
- RESOLVED
- CLOSED

Do not allow staff to make final decisions reserved for Senior Admin.

### G. Admin dashboard and reporting

Provide backend endpoints for a simple Admin dashboard.

Where supported by existing database information, include:

- Total Isibo Leaders.
- Total Akagali Leaders.
- Active and suspended leader accounts.
- Total Checking Team staff.
- Pending approval requests.
- Open incident reports.
- Total Isibo units.
- Total Akagali units.
- Election activity and current election statuses.

Do not fabricate statistics or return misleading placeholder values.

Use efficient database queries and avoid unnecessary heavy operations.

### H. Audit logs

Create or reuse a reliable audit logging mechanism.

Record sensitive operations, including:

- Leader account creation and updates.
- Account suspension and activation.
- Approval requests and decisions.
- Checking Team permission changes.
- Election creation and configuration changes.
- Election suspension or invalidation.
- Incident investigation decisions.

Each audit record should capture relevant information such as:

- Actor.
- Action.
- Affected record.
- Timestamp.
- Reason where applicable.
- Previous and new values where appropriate.
- Relevant approval or incident reference.

Audit records must be protected from ordinary modification or deletion.

Do not log passwords, authentication tokens, or unnecessary sensitive personal information.

## 5. Shared authorization architecture for Isibo and Akagali

This is an important architectural requirement.

Do not build permissions in a way that assumes all leaders have the same access.

The Isibo Leader operates within one Isibo.

The Akagali Leader operates across all Isibo units within their Akagali and can perform selected Isibo-level operations within that wider jurisdiction.

Design authorization so that:

- Shared capabilities can be reused.
- Permissions are checked against the user's administrative jurisdiction.
- An Isibo Leader cannot access another Isibo's protected records.
- An Akagali Leader can access records across their own Akagali.
- An Akagali Leader can perform explicitly authorized Isibo-level operations within their Akagali.
- Admin has platform-wide administrative access according to assigned permissions.
- Household personal information remains protected.
- Leaders cannot freely modify household personal information.

Avoid hardcoding jurisdiction IDs or trusting IDs supplied by the frontend without checking the authenticated user's permissions.

The future Isibo and Akagali modules must be able to reuse this authorization foundation.

## 6. Database and API implementation

Inspect the existing database schema before creating tables.

Reuse existing models and tables where appropriate.

If new tables or columns are required:

- Create proper database migrations using the existing migration system.
- Add appropriate foreign keys and indexes.
- Define suitable constraints.
- Preserve existing records.
- Avoid destructive migrations.
- Ensure migrations can be safely applied in the established deployment workflow.

Follow existing API conventions for:

- Route organization.
- Controllers.
- Services.
- Models.
- Validation.
- Error handling.
- Authentication and authorization.

Use transactions for operations that modify multiple related records.

Implement pagination for potentially large administrative lists.

Validate all request inputs on the backend.

## 7. Security requirements

- Enforce authentication and authorization on every protected endpoint.
- Prevent privilege escalation.
- Validate jurisdiction and ownership on the server.
- Protect sensitive personal information.
- Avoid insecure direct object references.
- Prevent unauthorized approval decisions.
- Prevent staff from performing actions outside their assigned responsibilities.
- Keep audit history reliable.
- Do not expose internal errors or secrets in API responses.

## 8. Implementation rules

Work directly within the existing backend repository.

Follow these rules:

1. Inspect the project before changing anything.
2. Reuse the existing architecture.
3. Implement the Admin backend in organized, maintainable modules.
4. Make only changes required for this task.
5. Do not rebuild existing working functionality.
6. Do not modify the React frontend.
7. Do not replace PostgreSQL or the existing database architecture.
8. Do not delete or reset existing data.
9. Do not execute production migrations or restart production services.
10. Do not add unnecessary dependencies.
11. Do not create duplicate models, routes, or permission systems.
12. Do not silently skip failed tests or migrations.
13. Do not invent existing business rules where requirements remain unspecified.

If an important architectural or business-rule ambiguity prevents safe implementation, explain it clearly before making a risky assumption.

## 9. Testing

Add or update tests using the testing framework already present in the repository.

Test at least:

- Admin authentication and authorization.
- Leader account creation and management.
- Approval workflow.
- Checking Team permissions.
- Jurisdiction-based access restrictions.
- Unauthorized access attempts.
- Audit log creation.
- Election administration permissions.
- Input validation and error handling.

Do not run destructive tests against production data.

## 10. Final delivery report

After implementation, provide a concise report containing:

1. Existing backend architecture discovered.
2. Admin modules implemented.
3. New or updated database tables and migrations.
4. API endpoints created or updated.
5. Permission and authorization structure.
6. Tests executed and their results.
7. Any unresolved issues or requirements.
8. Exact commands needed to apply migrations and test locally or in a safe environment.

Do not claim that something works unless it has actually been implemented and tested.

The objective is a clean, secure, maintainable Admin backend that can serve as the foundation for the rest of UMS.

**Prioritize correct functionality, data safety, clear permissions, and minimal unnecessary changes.**