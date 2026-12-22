# UMS — Complete Backend Development According to the Official System Documentation

You are working on the backend of the **UMS (Community & Household Management System)**.

There is a separate team developing the frontend. They are using the same official UMS system documentation.

Your responsibility is to build and complete the backend so that the frontend team has all the necessary APIs, business logic, database structures, permissions and workflows to implement the complete system.

**Do not focus on frontend development. Your primary responsibility is the backend.**

## 1. Source of truth

Use the existing official UMS documentation as the primary specification.

The documentation defines:
- System purpose and architecture.
- Role hierarchy and responsibilities.
- Household and resident management.
- Akagali and Isibo administration.
- Community activities and contributions.
- Visitors and infrastructure.
- Relocation workflows.
- Elections and the Checking Team.
- Security, privacy and authorization requirements.

Do not limit implementation to the features already visible in the Admin frontend.

The frontend is only one client of the system. Backend functionality must support the complete documented system, including features that the frontend team has not implemented yet.

If an important requirement is unclear, identify it and report it rather than silently inventing a business rule.

## 2. Inspect the existing backend first

Current backend technology:
- Node.js
- Express 5
- PostgreSQL
- Plain `pg`
- cookie-session
- bcrypt

Inspect the existing implementation, including:
- Database schema and migrations.
- Existing models and query functions.
- Routes and controllers.
- Authentication.
- Authorization and permissions.
- Admin foundation.
- Existing tests.
- Legacy UMS functionality.

The Admin backend foundation has already been implemented.

The latest reported test results are:
- Backend: 59 tests passed.
- Frontend: 11 tests passed.
- Admin browser checks: 46 passed.

The existing database has already received migration `002_admin_foundation.sql` (now `008_admin_foundation.sql`), and the first Senior Admin account exists.

Preserve working functionality and existing records.

Do not unnecessarily rebuild existing modules.

## 3. Perform a complete backend requirements audit

Before implementing new functionality, compare the official documentation against the existing backend.

Create a requirements matrix showing:

| Module | Required backend functionality | Existing status | Missing work |
|---|---|---|---|
| Authentication | Login, logout, sessions, password management | Verify | Identify gaps |
| Admin | Platform administration | Verify | Identify gaps |
| Akagali | Akagali-level operations | Verify | Identify gaps |
| Isibo | Isibo-level operations | Verify | Identify gaps |
| Household | Household and member management | Verify | Identify gaps |
| Visitors | Visitor registration and history | Verify | Identify gaps |
| Umuganda | Community activities and records | Verify | Identify gaps |
| Announcements | Notices and community posts | Verify | Identify gaps |
| Contributions | Contribution records and payments | Verify | Identify gaps |
| Infrastructure | Community infrastructure records | Verify | Identify gaps |
| Relocations | Resident relocation workflow | Verify | Identify gaps |
| Elections | Complete election workflow | Verify | Identify gaps |
| Checking Team | Specialized election responsibilities | Verify | Identify gaps |
| Incidents | Reporting and investigations | Verify | Identify gaps |
| Reports | Authorized reporting and statistics | Verify | Identify gaps |
| Audit | Sensitive action history | Verify | Identify gaps |

This is an audit, not permission to rebuild everything. Reuse working implementations.

## 4. Implement the complete backend functionality

### A. Authentication and account management

Implement and verify:
- Secure login and logout.
- Session management and expiration.
- Password changes and recovery where specified.
- Account activation and suspension.
- Role and permission retrieval.
- Secure account creation and invitation/activation workflows.
- Appropriate authentication for every user category.

The Household Head must create their own password. Leaders must never know residents' passwords.

Ensure the existing legacy authentication is considered when integrating new account types. Do not unnecessarily break existing login functionality.

### B. Admin and leadership hierarchy

Implement all documented operations for:
- Senior Admin.
- Admin.
- Akagali Leader.
- Isibo Leader.

Support:
- Leader account creation.
- Account updates.
- Activation and deactivation.
- Suspension and reactivation requests.
- Approval workflows.
- Account history.
- Jurisdiction assignment.
- Appropriate reporting and oversight.

Enforce the hierarchy and jurisdiction from authenticated database records.

Akagali Leaders must be able to perform the documented Isibo-level operations across their own Akagali, not merely view Isibo information.

Isibo Leaders must remain restricted to their own Isibo.

Do not trust jurisdiction IDs submitted by the frontend.

### C. Household and resident management

Implement:
- Household registration.
- Household Head registration.
- Household member registration.
- Resident profiles.
- Resident search.
- Resident verification status.
- Household membership management.
- Appropriate duplicate detection.
- Authorized resident and household statistics.
- Account activation invitations.

Support the documented registration options:
1. Isibo Leader registers a Household Head, who then adds household members.
2. Isibo Leader registers individual residents directly.

Respect the documented distinction between adults with National IDs, adults without IDs and children.

Do not expose sensitive identity information unnecessarily.

Leaders must not freely edit household personal information. They can view information within their jurisdiction and request corrections from the Household Head.

### D. Visitors

Implement:
- Visitor registration.
- Visitor identity and contact details.
- Origin information.
- Arrival records.
- Present/departed status.
- Departure updates.
- Visitor history.
- Authorized visitor statistics.

### E. Umuganda and community activities

Implement the documented functionality for:
- Activity/project registration.
- Dates and descriptions.
- Achievements.
- Participants.
- Costs and financial records where applicable.
- Photos or supporting attachments.
- Activity history.
- Authorized reporting.

### F. Announcements and community posts

Support:
- Government/community announcements.
- Authorized announcement creation and management.
- Looking-for posts.
- Found-item posts.
- Replies and conversations.
- Appropriate visibility and jurisdiction restrictions.

### G. Contributions and payments

Support the documented contribution categories:
- Umusanzu.
- Umutekano.
- Igiceri.
- Ejoheza.

Implement:
- Contribution records.
- Payment history.
- Amounts due.
- Payment periods.
- Outstanding balances.
- Transaction references.
- Payment status.
- Authorized financial reports.

Do not invent a payment provider or integrate an unapproved provider. Keep payment integration extensible until the provider is selected.

Ensure transactions are traceable and prevent duplicate payment processing.

### H. Infrastructure

Implement:
- Infrastructure records.
- Infrastructure categories.
- Location and jurisdiction.
- Creation and updates by authorized leaders.
- Infrastructure history.
- Community infrastructure listings.

For example, an Isibo Leader must be able to register a newly opened shop, which then appears in the relevant infrastructure information.

### I. Relocation workflow

Implement the documented resident relocation process:

1. Resident submits a relocation request.
2. Current Isibo Leader reviews the request and supporting information.
3. Current Isibo Leader approves closure of the old Isibo registration.
4. New Isibo Leader registers the resident in the new Isibo.
5. Target completion period is 24 hours.
6. If delayed, the new Isibo Leader must provide an explanation.

Preserve historical registration information.

Do not delete the resident's account or erase previous jurisdiction history.

### J. Elections

Implement the complete documented election backend.

Include:
- Election creation and configuration.
- Election jurisdiction.
- Candidate applications.
- Candidate verification.
- Candidate approval and rejection.
- Voter eligibility handling.
- Voting sessions.
- One vote per eligible person per election.
- Ballot secrecy.
- Vote integrity.
- Election monitoring.
- Incident reporting.
- Election review.
- Result calculation.
- Result approval.
- Election invalidation.

Important requirements:
- A candidate must be verified and approved before publication.
- A voter must not vote twice in the same election.
- Voter identity must remain separate from ballot selection.
- Admins and Checking Team staff must not see individual vote choices.
- Election results must not be published before the required review and approval.
- Original election records must be preserved if an election is invalidated.

Do not treat National ID possession alone as proof of eligibility. Election-specific criteria must be configurable and enforced according to approved rules.

### K. Checking Team

Implement the specialized Checking Team responsibilities:

- Candidate verification.
- Voter-account auditing.
- Vote auditing.
- Election monitoring.
- Incident reporting.
- Investigation.
- Evidence recording.
- Findings and escalation.

Support different staff responsibilities and a supervisor.

Staff must not automatically receive unrestricted Admin permissions.

Senior Admin retains the documented final decision authority for restricted election and incident decisions.

### L. Incidents and investigations

Implement:
- Incident submission.
- Incident categorization.
- Evidence attachments.
- Assignment.
- Investigation progress.
- Findings.
- Escalation.
- Final decisions.
- Complete incident history.

Every sensitive decision must be traceable.

### M. Reports and audit logs

Provide the necessary authorized backend endpoints for:
- Platform statistics.
- Akagali statistics.
- Isibo statistics.
- Household and resident statistics.
- Contribution reports.
- Community activity reports.
- Leadership reports.
- Checking Team reports.
- Election reports.
- Incident reports.
- Administrative audit logs.

Support filtering and pagination where appropriate.

Audit records must be protected against unauthorized modification or deletion.

## 5. Backend API completeness

For every documented module, implement the necessary REST API endpoints.

Do not create endpoints merely to make the frontend work around missing functionality.

The APIs must support the actual documented business operations.

For every endpoint:
- Validate input.
- Enforce authentication.
- Enforce role permissions.
- Enforce jurisdiction restrictions.
- Return consistent response structures.
- Handle errors properly.
- Prevent unauthorized data disclosure.
- Support pagination and filtering for large collections where appropriate.
- Record sensitive operations in the audit log.

The two previously identified gaps—Akagali/Isibo unit listings and resident search—should be included in the wider backend implementation, not treated as the only remaining backend work.

## 6. Database and architecture

Use PostgreSQL and the existing backend architecture.

Requirements:
- Additive, reversible migrations where practical.
- Appropriate primary and foreign keys.
- Database constraints.
- Indexes for frequently queried data.
- Transactions for multi-step operations.
- Data integrity and historical records.
- Avoid unnecessary duplication.
- Preserve existing UMS data.

Do not truncate or replace existing user records.

Do not run destructive migrations against the real database.

Do not run the legacy import script against a database already in use.

## 7. Security and authorization

Security is a core requirement.

Implement:
- Role-based access control.
- Jurisdiction-aware authorization.
- Separation of duties.
- Sensitive-action audit trails.
- Input validation.
- Secure session handling.
- Password hashing.
- Protection against privilege escalation.
- Protection against cross-jurisdiction data access.
- Appropriate protection of National IDs and personal information.
- Secure file upload validation where applicable.

The backend must be the final authority for every permission.

Never rely on frontend visibility restrictions as security.

## 8. Testing

Add meaningful backend tests for all implemented modules.

Test:
- Normal successful operations.
- Invalid input.
- Missing authentication.
- Unauthorized roles.
- Cross-Isibo access.
- Cross-Akagali access.
- Privilege escalation attempts.
- Duplicate operations.
- Invalid workflow transitions.
- Sensitive data exposure.
- Historical record preservation.
- Audit logging.
- Database transaction failures where relevant.

Preserve the existing 59 passing backend tests.

Run the complete backend test suite after implementation.

Use isolated test schemas and ensure they are cleaned up safely.

## 9. Strict development boundaries

This is a backend assignment.

**Do not:**
- Build or redesign React pages.
- Modify frontend components.
- Modify frontend routing.
- Modify frontend styling.
- Implement frontend workarounds.
- Modify unrelated frontend files.
- Deploy to the VPS.
- Modify production data.
- Reset the existing database.
- Introduce unnecessary packages.
- Change established business rules without approval.

You may inspect frontend API usage to understand integration requirements, but do not take over the frontend team's work.

## 10. Final report

When finished, provide:

1. Complete list of backend modules audited.
2. Complete list of backend endpoints implemented.
3. Existing endpoints reused.
4. Missing documentation requirements identified.
5. Database migrations and tables added or modified.
6. Authorization rules implemented.
7. Security improvements.
8. Tests added and results.
9. Complete backend test results.
10. Features still incomplete.
11. Decisions requiring my confirmation.

Separate completed functionality from proposed functionality.

**Final objective:** Build a complete, secure and reliable UMS backend that implements the official system documentation and provides the frontend team with all necessary APIs. Do not stop after making the Admin dashboard work. The entire UMS system must be supported by the backend.

Work incrementally, preserve working functionality, and report important architectural decisions before making changes that could affect existing data or business rules.