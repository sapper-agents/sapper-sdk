import {
  Address,
  Banner,
  Box,
  Heading,
  Link,
  Row,
  Section,
  Text,
} from '@metamask/snaps-sdk/jsx';

import { HOME } from './deployment';
import { ago, count, day, money } from './format';
import type { Insight, Pot, Upgrade } from './insight';

const RECENT = 7 * 86_400;
const SITE = 'https://sapperagents.com/docs';
const CONTRACTS = 'https://github.com/sapper-agents/sapper-contracts';
const NETWORK = HOME.network;
const ASSET = HOME.asset.symbol;

export function render(insight: Insight) {
  switch (insight.kind) {
    case 'other-chain':
      return (
        <Box>
          <Text>{`This Snap reads Sapper's contracts on ${NETWORK}. This transaction is on another network, so there is nothing to show.`}</Text>
        </Box>
      );
    case 'deploy':
      return (
        <Box>
          <Heading>New contract</Heading>
          <Text>This transaction deploys a contract. Once it is live, its owner can opt it in to Sapper.</Text>
        </Box>
      );
    case 'unreachable':
      return (
        <Box>
          <Text>
            {`Sapper couldn't read ${NETWORK} through MetaMask, so there are no details to show. Your transaction is unaffected.`}
          </Text>
        </Box>
      );
    case 'account':
      return (
        <Box>
          <Heading>Not a contract</Heading>
          <Text>{`This address has no contract code on ${NETWORK}. Sapper watches contracts only.`}</Text>
        </Box>
      );
    case 'sapper':
      return (
        <Box>
          <Heading>{`Sapper's ${insight.name}`}</Heading>
          <Text>{`One of Sapper's own contracts on ${NETWORK}. Its source code is public.`}</Text>
          <Text>
            <Link href={`${HOME.explorer}/address/${insight.address}`}>View it on the explorer</Link>
          </Text>
          <Text>
            <Link href={CONTRACTS}>View the contracts</Link>
          </Text>
        </Box>
      );
    case 'unwatched':
      return (
        <Box>
          <Heading>Not watched by Sapper</Heading>
          <Text>
            {insight.optedInAt
              ? `Its owner opted it in on ${day(insight.optedInAt)} and later opted out. Sapper's agents no longer test it, and no bounty pot backs it.`
              : "Its owner has not opted it in, so Sapper's agents don't test it and no bounty pot backs it."}
          </Text>
          {insight.upgrade ? <Section>{implementation(insight.upgrade, insight.now)}</Section> : null}
          <Text color="muted" size="sm">
            Sapper only watches contracts whose owners opt in. <Link href={SITE}>How Sapper works</Link>
          </Text>
        </Box>
      );
    case 'watched':
      return (
        <Box>
          <Heading>Watched by Sapper</Heading>
          <Text>
            Its owner opted it in, so Sapper's agents test each change on a private fork. Confirmed bugs are
            paid from the owner's bounty pot.
          </Text>
          {insight.paused ? (
            <Banner title="New findings are paused" severity="warning">
              <Text>Sapper isn't taking new findings for this pot right now. The owner can still withdraw its balance.</Text>
            </Banner>
          ) : null}
          {insight.pot.unlocked === 0n ? (
            <Banner title="No funds available in the pot" severity="warning">
              <Text>{`Sapper holds new scans of this contract until its owner adds ${ASSET}.`}</Text>
            </Banner>
          ) : null}
          <Section>
            <Row label="Watched since">
              <Text>{day(insight.since)}</Text>
            </Row>
            <Row label="Opted in by">
              <Address address={insight.client} />
            </Row>
          </Section>
          {pot(insight.pot)}
          <Section>
            {insight.findings ? (
              <Box>
                <Row label="Confirmed findings">
                  <Text>{count(insight.findings.confirmed)}</Text>
                </Row>
                <Row label="Bounties paid">
                  <Text>{count(insight.findings.settled)}</Text>
                </Row>
              </Box>
            ) : (
              <Row label="Findings" tooltip="This network connection did not return the finding history.">
                <Text>Unavailable</Text>
              </Row>
            )}
            {insight.upgrade ? implementation(insight.upgrade, insight.now) : null}
          </Section>
          <Text color="muted" size="sm">
            Watched means Sapper monitors this contract and its owner funds bounties. It is not a safety rating
            or an audit. <Link href={SITE}>How Sapper works</Link>
          </Text>
        </Box>
      );
  }
}

function pot({ unlocked, locked, table }: Pot) {
  const price = (amount: bigint) => <Text>{amount === 0n ? 'No bounty' : money(amount)}</Text>;
  return (
    <Box>
      <Section>
        <Heading size="sm">Bounty pot</Heading>
        <Row label="Available" tooltip={`Unlocked ${ASSET}. One pot covers every contract this owner opted in.`}>
          <Text>{money(unlocked)}</Text>
        </Row>
        <Row label="Held for open findings">
          <Text>{money(locked)}</Text>
        </Row>
      </Section>
      <Section>
        <Heading size="sm">Bounty per finding</Heading>
        <Row label="Critical">{price(table.critical)}</Row>
        <Row label="High">{price(table.high)}</Row>
        <Row label="Medium">{price(table.medium)}</Row>
        <Row label="Low">{price(table.low)}</Row>
        <Text color="muted" size="sm">
          Paid at the finding's severity, up to the available balance.
        </Text>
      </Section>
    </Box>
  );
}

function implementation(upgrade: Upgrade, now: number) {
  const tooltip = 'This contract is an upgradeable proxy. Its owner can change the code it runs.';
  if (upgrade.kind === 'changed') {
    const recent = upgrade.at !== null && now - upgrade.at <= RECENT;
    const when =
      upgrade.at === null
        ? `Changed at block ${count(upgrade.block)}`
        : recent
          ? `Changed ${ago(now, upgrade.at)}`
          : `Last changed ${day(upgrade.at)}`;
    return (
      <Row label="Implementation" variant={recent ? 'warning' : 'default'} tooltip={tooltip}>
        <Text>{when}</Text>
      </Row>
    );
  }
  const text =
    upgrade.kind === 'unknown'
      ? 'Change history unavailable'
      : upgrade.since === null
        ? 'No recent change'
        : `Unchanged since ${day(upgrade.since)}`;
  return (
    <Row label="Implementation" tooltip={tooltip}>
      <Text>{text}</Text>
    </Row>
  );
}
