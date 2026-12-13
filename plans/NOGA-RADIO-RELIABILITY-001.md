# NOGA-RADIO-RELIABILITY-001 | Zigbee service continuity and recovery qualification

13 December 2026 · Maintainer review · Documentation only

## Objective and publication boundary

Demonstrate that a supported adapter and a single service instance can survive a temporary loss of connectivity, restart and resume receipt delivery without silently replacing the network. The unit under test owns the coordinator port and transports raw frames over the local socket. A consuming application determines their meaning. An acknowledgement is not a device observation.

This repository publishes corresponding source. Preserve each release tag and its source identity. Keep this document on a review branch pending a maintainer decision about where non-release documentation belongs. Do not merge documentation into a frozen export, rewrite history, create a release tag or change an automated export. A maintainer may retain the PR as the plan and reference it in the documentation workflow. Implementation changes follow the normal source and release process.

## Execution sequence

| Step | Prerequisite and owner | Work and pass condition |
|---|---|---|
| RAD-01 | Maintainer, software only | Pin the revision, Node version and lockfile. Run the documented build and tests. Inventory identity, backup, adapter, event and instance coverage. Add a synthetic adapter and socket fixture only for uncovered cases in the development source. Show repeatable input and expected events. |
| RAD-02 | Test owner after 01 | Compare clean startup, port busy, absent adapter, interrupted socket and service restart. A second process must not take an occupied port. Failed startup cannot claim readiness or create a network. |
| RAD-03 | Test owner after 01 | Exercise burst, delayed and repeated frames across disconnect and reconnect. Compare input bytes with socket output. Validate receipt sequence and monotonic time within the documented boot boundary. Capture gaps explicitly in the test report. Never generate an observation to fill a gap. |
| RAD-04 | Maintainer after 02–03 | With disposable test state, compare a valid saved network, invalid copy and interrupted restore. Preserve the original, reject unsupported input and verify that no automatic network formation or join window follows an error. |
| RAD-05 | Hardware test owner after 04, authorized bench only | For each supported transport under test, capture a reference exchange, disconnect and reconnect the adapter, then restart the service. Use an isolated test network and an independent device report. Confirm membership and identity without pairing again. |
| RAD-06 | Release maintainer after 05 | Publish a sanitized compatibility table by revision, adapter family, transport and firmware. Carry unsupported and untested combinations separately. Require a source-to-artifact match before attributing results to any published version. |

## Measurement protocol

Start with the documented zstack family. Record serial and TCP cases independently. Expand the matrix only when a maintainer identifies a supported combination. A test fixture for another adapter is not a support claim.

For each authorized combination propose ten disconnect cycles and ten service restarts. Record the count completed, failure count, manual interventions, longest interruption and time from transport availability to the first new valid device report. Record missing reports as timeouts under a predeclared test window. Keep them in the denominator. Separate process readiness from end-to-end recovery.

Stop on changed network identity, lost membership, two concurrent owners, unintended network creation, altered frame bytes or false readiness. Retain the failing synthetic case, restore the isolated baseline and repeat the affected series on the corrected revision. Never use a live household as a fault-injection fixture.

## First review result

The first deliverable is a gap table, test command output and a proposed fixture list. A software-only pass does not close the hardware gate. If hardware is unavailable, report the exact unverified combinations and the next required evidence.

## Handoff and evidence

Start with RAD-01. Use the public issue tracker to reconcile any existing work. For each case, record the source tag or commit, tool versions, test identifier, expected result, observed result and evidence location. A missing hardware run stays unverified. Never publish network identifiers, keys, raw household traffic or private logs. This proposal changes no tag or release.

## Reference points

- [Public service contract and corresponding source policy](https://github.com/Noga-Technology/noga-radio-service/blob/565e5ef208151a3d6f64dcf35bd45dbab4894c10/README.md)
- [Build and test scripts](https://github.com/Noga-Technology/noga-radio-service/blob/565e5ef208151a3d6f64dcf35bd45dbab4894c10/package.json)
- [Existing backup tests](https://github.com/Noga-Technology/noga-radio-service/blob/565e5ef208151a3d6f64dcf35bd45dbab4894c10/src/backup.test.ts)
- [Identity tests](https://github.com/Noga-Technology/noga-radio-service/blob/565e5ef208151a3d6f64dcf35bd45dbab4894c10/src/identity.test.ts)
- [Instance tests](https://github.com/Noga-Technology/noga-radio-service/blob/565e5ef208151a3d6f64dcf35bd45dbab4894c10/src/instances.test.ts)
