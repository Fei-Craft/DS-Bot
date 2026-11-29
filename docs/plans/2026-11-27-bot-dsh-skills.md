# Select DSH skills for a Bot

## User workflow

Two Bots can use the same workspace while each offers different skills from its DSH Agent preset. Open a Bot in Settings > Team > Bots, choose **Only selected skills**, check the desired names and save. Choosing **Use DSH defaults** restores normal discovery. An empty selection intentionally offers none of the inherited skills. Local CLI routes use the CLI's skill configuration.

The browser folder menu can reveal dot directories and accepts a typed path. The host resolves that path on the machine running DSH. Selecting a working folder uses the existing workspace and privacy checks.

## Runtime and ownership

DSH owns the skill definitions, source directories and companion files. The Bot record stores the selected names. A missing field means inherit and an array means restrict. Reading a catalog uses the Bot’s preset and working folder. Each actual Agent applies the selection in its own context, including group sessions with a different working folder. DSH continues to resolve the selected definitions and their resource bases. The policy applies to skill discovery and invocation. File access continues to follow the Bot’s ordinary permissions.

Team capabilities and Feature Packs keep their existing attachment lifecycle. A team skill explicitly attached or loaded in a session remains available there, even when the selection excludes the inherited skill of the same name. Detaching or dropping it restores the inherited selection. Preserving this distinction avoids a second copy of each skill and allows editing the original source to update subsequent invocations.

## Scope

This change implements individual selection in issue #1341. Reusable selection sets, MCP selection and portable bundle import can be considered separately.
