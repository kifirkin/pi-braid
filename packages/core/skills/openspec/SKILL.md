---
name: openspec
description: "Use when writing or changing a specification in OpenSpec format: requirements with SHALL/MUST/SHOULD keywords and Given/When/Then scenarios, delta specs (ADDED/MODIFIED/REMOVED), change folders (proposal, specs, design, tasks), and verification against the spec. Not for terse implementation plans or ordinary prose documentation."
validated: 2026-12-17
verdict: UNVALIDATED
triggers:
  - openspec
  - delta spec
  - spec-driven development
  - given when then
  - change proposal spec
  - acceptance criteria spec
---

# OpenSpec Integration

Spec-driven development for agents that need a durable contract before code: structured specs, delta-based change tracking, and verification against observable behavior.

## Core concepts

A specification describes what the system does, not how it does it.

| Belongs in a spec                  | Stays out of a spec               |
| ---------------------------------- | --------------------------------- |
| Observable user-facing behavior    | Internal class and function names |
| Inputs, outputs, error conditions  | Library or framework choices      |
| Security and reliability limits    | Step-by-step implementation       |
| Testable Given/When/Then scenarios | Detailed execution plans          |

### Spec file shape

```markdown
# <Domain> Specification

## Purpose

High-level description of this spec's domain.

## Requirements

### <Requirement name>

The system SHALL <behavior>.

#### Scenario: <title>

- GIVEN <context>
- WHEN <action>
- THEN <expected outcome>
- AND <additional outcome>
```

Keywords follow RFC 2119 conventions: **MUST** / **SHALL** are absolute, **SHOULD** is recommended with exceptions allowed, and **MAY** is optional.

## Delta specs

For a change to an existing system, write a delta spec describing only what changes:

```markdown
# Delta for <Domain>

## ADDED Requirements

### Requirement: <Feature>

The system SHALL <new behavior>.

#### Scenario: <title>

- GIVEN <context>
- WHEN <action>
- THEN <expected outcome>

## MODIFIED Requirements

### Requirement: <Existing Feature>

The system MUST <changed behavior>.
(Previously: <old behavior>)

#### Scenario: <title>

- GIVEN <context>
- WHEN <action>
- THEN <expected outcome>

## REMOVED Requirements

### Requirement: <Deprecated Feature>

(Reason for removal.)
```

When a change is archived: ADDED is appended to the main spec, MODIFIED replaces the matching requirement, and REMOVED is deleted.

## Change folder structure

Every proposed modification gets its own folder:

```
openspec/changes/<change-name>/
  proposal.md
  design.md
  tasks.md
  specs/<domain>/spec.md
```

The flow is `proposal -> specs -> design -> tasks -> implement -> verify -> archive`:

| Artifact      | Answers | Minimum content                                          |
| ------------- | ------- | -------------------------------------------------------- |
| `proposal.md` | why     | Intent, in scope, out of scope, high-level approach      |
| `specs/`      | what    | Requirements and scenarios, as delta specs               |
| `design.md`   | how     | Technical approach, decisions with reasons, file changes |
| `tasks.md`    | steps   | Numbered checklist                                       |

## Workflow selection

| Situation                          | Process                                                       |
| ---------------------------------- | ------------------------------------------------------------- |
| Clear requirements, simple change  | proposal -> design -> tasks -> implement                      |
| Complex behavioral change          | proposal -> specs -> design -> tasks -> implement -> verify   |
| Bug fix, minimal scope             | proposal -> tasks -> implement                                |
| Exploratory / unclear requirements | research -> proposal -> specs -> design -> tasks -> implement |
| Parallel streams                   | one change folder per stream, implement one at a time         |

If you cannot write a clear proposal, you need more exploration. If you cannot write the spec, you do not understand the behavior well enough to implement it.

## Verification and archive

When verifying an implementation against a spec, check every `SHALL` and `MUST` for a corresponding code path, every scenario for a test or observable check, every ADDED section for new code, every MODIFIED section for changed code, and every REMOVED section for absent references.

Archive a completed change by merging its delta into `openspec/specs/<domain>/spec.md` and moving the change folder under `openspec/changes/archive/<date>-<name>/`.

## Minimal example

```markdown
# Proposal: Fix login redirect loop

## Intent

Users get stuck in a redirect loop when their session expires during checkout.

## Scope

In scope: existing redirect parameter check.
Out of scope: UI changes.

## Approach

Check for an existing redirect parameter before appending a new one.
```

```markdown
## 1. Fix redirect logic

- [ ] 1.1 Add redirect-exists check in auth middleware
- [ ] 1.2 Add a redirect-loop test scenario
```
