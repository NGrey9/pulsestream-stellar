#![no_std]
//! PulseStream Stellar — Continuous Payroll Streaming, Milestone Escrow & Atomic BPS Revenue Split
//! Built cleanly from scratch for Stellar Hacks: Full Orbit (Soroban SDK v23, MIT License).

use soroban_sdk::{
    contract, contracterror, contractimpl, contracttype, symbol_short, token, Address, Env, Vec,
};

const MAX_BPS: u32 = 10_000;
const MAX_SPLIT_RECIPIENTS: u32 = 8;
const MAX_MILESTONES: u32 = 10;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum PulseError {
    InvalidAmount = 1,
    InvalidTimeWindow = 2,
    InvalidCliff = 3,
    StreamNotFound = 4,
    StreamAlreadyCancelled = 5,
    NotCancelable = 6,
    NothingClaimable = 7,
    Unauthorized = 8,
    ArithmeticOverflow = 9,
    InvalidBpsSum = 10,
    TooManyRecipients = 11,
    EmptyRecipients = 12,
    EscrowNotFound = 13,
    InvalidMilestones = 14,
    MilestoneAlreadyPaid = 15,
    EscrowDisputed = 16,
    EscrowNotDisputed = 17,
    EscrowClosed = 18,
    SamePartyInvalid = 19,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Stream {
    pub id: u64,
    pub sender: Address,
    pub recipient: Address,
    pub token: Address,
    pub total_amount: i128,
    pub withdrawn: i128,
    pub start_ts: u64,
    pub cliff_ts: u64,
    pub end_ts: u64,
    pub cancelable: bool,
    pub cancelled: bool,
    pub cancelled_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MilestoneEscrow {
    pub id: u64,
    pub client: Address,
    pub contributor: Address,
    pub arbiter: Address,
    pub token: Address,
    pub total_amount: i128,
    pub released_amount: i128,
    pub milestone_amounts: Vec<i128>,
    pub paid_mask: u32,
    pub disputed: bool,
    pub closed: bool,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct SplitRecipient {
    pub account: Address,
    pub bps: u32,
}

#[contracttype]
#[derive(Clone)]
enum DataKey {
    NextStreamId,
    Stream(u64),
    NextEscrowId,
    Escrow(u64),
    TotalSplitsExecuted,
    TotalVolumeStroops,
}

fn compute_vested(stream: &Stream, now: u64) -> Result<i128, PulseError> {
    let effective_now = if stream.cancelled {
        stream.cancelled_at
    } else {
        now
    };
    if effective_now < stream.cliff_ts || effective_now <= stream.start_ts {
        return Ok(0);
    }
    if effective_now >= stream.end_ts {
        return Ok(stream.total_amount);
    }
    let elapsed = (effective_now - stream.start_ts) as i128;
    let duration = (stream.end_ts - stream.start_ts) as i128;
    if duration <= 0 {
        return Err(PulseError::InvalidTimeWindow);
    }
    let num = stream
        .total_amount
        .checked_mul(elapsed)
        .ok_or(PulseError::ArithmeticOverflow)?;
    Ok(num / duration)
}

fn bump_volume(env: &Env, amount: i128) -> Result<(), PulseError> {
    let prev: i128 = env
        .storage()
        .instance()
        .get(&DataKey::TotalVolumeStroops)
        .unwrap_or(0);
    let next = prev
        .checked_add(amount)
        .ok_or(PulseError::ArithmeticOverflow)?;
    env.storage()
        .instance()
        .set(&DataKey::TotalVolumeStroops, &next);
    Ok(())
}

#[contract]
pub struct PulseStreamContract;

#[contractimpl]
impl PulseStreamContract {
    /// Create a continuous linear token vesting stream locked inside the Soroban contract.
    #[allow(clippy::too_many_arguments)]
    pub fn create_stream(
        env: Env,
        sender: Address,
        recipient: Address,
        token: Address,
        total_amount: i128,
        start_ts: u64,
        cliff_ts: u64,
        end_ts: u64,
        cancelable: bool,
    ) -> Result<u64, PulseError> {
        sender.require_auth();
        if sender == recipient {
            return Err(PulseError::SamePartyInvalid);
        }
        if total_amount <= 0 {
            return Err(PulseError::InvalidAmount);
        }
        if end_ts <= start_ts {
            return Err(PulseError::InvalidTimeWindow);
        }
        if cliff_ts < start_ts || cliff_ts > end_ts {
            return Err(PulseError::InvalidCliff);
        }

        let token_client = token::Client::new(&env, &token);
        token_client.transfer(&sender, &env.current_contract_address(), &total_amount);

        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextStreamId)
            .unwrap_or(1);
        let next_id = id.checked_add(1).ok_or(PulseError::ArithmeticOverflow)?;
        env.storage()
            .instance()
            .set(&DataKey::NextStreamId, &next_id);

        let stream = Stream {
            id,
            sender: sender.clone(),
            recipient: recipient.clone(),
            token,
            total_amount,
            withdrawn: 0,
            start_ts,
            cliff_ts,
            end_ts,
            cancelable,
            cancelled: false,
            cancelled_at: 0,
        };
        env.storage().persistent().set(&DataKey::Stream(id), &stream);
        bump_volume(&env, total_amount)?;

        env.events().publish(
            (symbol_short!("stream"), symbol_short!("created"), id),
            (sender, recipient, total_amount),
        );
        Ok(id)
    }

    /// Read a stream by ID.
    pub fn get_stream(env: Env, stream_id: u64) -> Result<Stream, PulseError> {
        env.storage()
            .persistent()
            .get(&DataKey::Stream(stream_id))
            .ok_or(PulseError::StreamNotFound)
    }

    /// Compute exact currently claimable stroops at current ledger timestamp.
    pub fn claimable_amount(env: Env, stream_id: u64) -> Result<i128, PulseError> {
        let stream: Stream = env
            .storage()
            .persistent()
            .get(&DataKey::Stream(stream_id))
            .ok_or(PulseError::StreamNotFound)?;
        let vested = compute_vested(&stream, env.ledger().timestamp())?;
        if vested <= stream.withdrawn {
            return Ok(0);
        }
        Ok(vested - stream.withdrawn)
    }

    /// Withdraw all accrued claimable tokens to the stream recipient (Checks-Effects-Interactions).
    pub fn withdraw_stream(env: Env, stream_id: u64) -> Result<i128, PulseError> {
        let mut stream: Stream = env
            .storage()
            .persistent()
            .get(&DataKey::Stream(stream_id))
            .ok_or(PulseError::StreamNotFound)?;
        stream.recipient.require_auth();

        let vested = compute_vested(&stream, env.ledger().timestamp())?;
        let claimable = vested
            .checked_sub(stream.withdrawn)
            .ok_or(PulseError::ArithmeticOverflow)?;
        if claimable <= 0 {
            return Err(PulseError::NothingClaimable);
        }

        // Effects before interaction
        stream.withdrawn = stream
            .withdrawn
            .checked_add(claimable)
            .ok_or(PulseError::ArithmeticOverflow)?;
        env.storage()
            .persistent()
            .set(&DataKey::Stream(stream_id), &stream);

        let token_client = token::Client::new(&env, &stream.token);
        token_client.transfer(&env.current_contract_address(), &stream.recipient, &claimable);

        env.events().publish(
            (symbol_short!("stream"), symbol_short!("withdraw"), stream_id),
            (stream.recipient, claimable),
        );
        Ok(claimable)
    }

    /// Cancel a cancelable stream: settles exact accrued payout to recipient and refunds unvested remainder to sender.
    pub fn cancel_stream(env: Env, stream_id: u64) -> Result<(i128, i128), PulseError> {
        let mut stream: Stream = env
            .storage()
            .persistent()
            .get(&DataKey::Stream(stream_id))
            .ok_or(PulseError::StreamNotFound)?;
        stream.sender.require_auth();

        if !stream.cancelable {
            return Err(PulseError::NotCancelable);
        }
        if stream.cancelled {
            return Err(PulseError::StreamAlreadyCancelled);
        }

        let now = env.ledger().timestamp();
        let vested = compute_vested(&stream, now)?;
        let recipient_payout = vested
            .checked_sub(stream.withdrawn)
            .ok_or(PulseError::ArithmeticOverflow)?;
        let sender_refund = stream
            .total_amount
            .checked_sub(vested)
            .ok_or(PulseError::ArithmeticOverflow)?;

        // Effects first (conservation invariant: withdrawn_after + sender_refund == total_amount)
        stream.cancelled = true;
        stream.cancelled_at = now;
        stream.withdrawn = vested;
        env.storage()
            .persistent()
            .set(&DataKey::Stream(stream_id), &stream);

        let token_client = token::Client::new(&env, &stream.token);
        let contract_addr = env.current_contract_address();
        if recipient_payout > 0 {
            token_client.transfer(&contract_addr, &stream.recipient, &recipient_payout);
        }
        if sender_refund > 0 {
            token_client.transfer(&contract_addr, &stream.sender, &sender_refund);
        }

        env.events().publish(
            (symbol_short!("stream"), symbol_short!("cancel"), stream_id),
            (recipient_payout, sender_refund),
        );
        Ok((recipient_payout, sender_refund))
    }

    /// Lock a multi-milestone freelance/contractor escrow with designated arbiter.
    pub fn create_milestone_escrow(
        env: Env,
        client: Address,
        contributor: Address,
        arbiter: Address,
        token: Address,
        milestone_amounts: Vec<i128>,
    ) -> Result<u64, PulseError> {
        client.require_auth();
        if client == contributor || arbiter == client || arbiter == contributor {
            return Err(PulseError::SamePartyInvalid);
        }
        let count = milestone_amounts.len();
        if count == 0 || count > MAX_MILESTONES {
            return Err(PulseError::InvalidMilestones);
        }
        let mut total: i128 = 0;
        for i in 0..count {
            let amt = milestone_amounts.get(i).ok_or(PulseError::InvalidMilestones)?;
            if amt <= 0 {
                return Err(PulseError::InvalidAmount);
            }
            total = total.checked_add(amt).ok_or(PulseError::ArithmeticOverflow)?;
        }

        let token_client = token::Client::new(&env, &token);
        token_client.transfer(&client, &env.current_contract_address(), &total);

        let id: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextEscrowId)
            .unwrap_or(1);
        let next_id = id.checked_add(1).ok_or(PulseError::ArithmeticOverflow)?;
        env.storage()
            .instance()
            .set(&DataKey::NextEscrowId, &next_id);

        let escrow = MilestoneEscrow {
            id,
            client: client.clone(),
            contributor: contributor.clone(),
            arbiter,
            token,
            total_amount: total,
            released_amount: 0,
            milestone_amounts,
            paid_mask: 0,
            disputed: false,
            closed: false,
        };
        env.storage().persistent().set(&DataKey::Escrow(id), &escrow);
        bump_volume(&env, total)?;

        env.events().publish(
            (symbol_short!("escrow"), symbol_short!("created"), id),
            (client, contributor, total),
        );
        Ok(id)
    }

    pub fn get_escrow(env: Env, escrow_id: u64) -> Result<MilestoneEscrow, PulseError> {
        env.storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(PulseError::EscrowNotFound)
    }

    /// Client approves a specific milestone index, releasing its exact locked funds to contributor.
    pub fn approve_milestone(env: Env, escrow_id: u64, milestone_index: u32) -> Result<i128, PulseError> {
        let mut escrow: MilestoneEscrow = env
            .storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(PulseError::EscrowNotFound)?;
        escrow.client.require_auth();

        if escrow.closed {
            return Err(PulseError::EscrowClosed);
        }
        if escrow.disputed {
            return Err(PulseError::EscrowDisputed);
        }
        if milestone_index >= escrow.milestone_amounts.len() {
            return Err(PulseError::InvalidMilestones);
        }
        let bit = 1u32 << milestone_index;
        if (escrow.paid_mask & bit) != 0 {
            return Err(PulseError::MilestoneAlreadyPaid);
        }

        let amt = escrow
            .milestone_amounts
            .get(milestone_index)
            .ok_or(PulseError::InvalidMilestones)?;
        escrow.paid_mask |= bit;
        escrow.released_amount = escrow
            .released_amount
            .checked_add(amt)
            .ok_or(PulseError::ArithmeticOverflow)?;
        if escrow.released_amount >= escrow.total_amount {
            escrow.closed = true;
        }
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(escrow_id), &escrow);

        let token_client = token::Client::new(&env, &escrow.token);
        token_client.transfer(&env.current_contract_address(), &escrow.contributor, &amt);

        env.events().publish(
            (symbol_short!("escrow"), symbol_short!("paid"), escrow_id),
            (milestone_index, amt),
        );
        Ok(amt)
    }

    /// Either client or contributor raises an on-chain dispute freezing further client releases until arbiter rules.
    pub fn dispute_milestone(env: Env, escrow_id: u64, caller: Address) -> Result<(), PulseError> {
        caller.require_auth();
        let mut escrow: MilestoneEscrow = env
            .storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(PulseError::EscrowNotFound)?;
        if escrow.closed {
            return Err(PulseError::EscrowClosed);
        }
        if escrow.disputed {
            return Err(PulseError::EscrowDisputed);
        }
        if caller != escrow.client && caller != escrow.contributor {
            return Err(PulseError::Unauthorized);
        }
        escrow.disputed = true;
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(escrow_id), &escrow);
        env.events().publish(
            (symbol_short!("escrow"), symbol_short!("dispute"), escrow_id),
            caller,
        );
        Ok(())
    }

    /// Designated arbiter splits remaining locked escrow balance cleanly by contributor_bps (0..=10000).
    pub fn resolve_dispute(
        env: Env,
        escrow_id: u64,
        contributor_bps: u32,
    ) -> Result<(i128, i128), PulseError> {
        let mut escrow: MilestoneEscrow = env
            .storage()
            .persistent()
            .get(&DataKey::Escrow(escrow_id))
            .ok_or(PulseError::EscrowNotFound)?;
        escrow.arbiter.require_auth();

        if escrow.closed {
            return Err(PulseError::EscrowClosed);
        }
        if !escrow.disputed {
            return Err(PulseError::EscrowNotDisputed);
        }
        if contributor_bps > MAX_BPS {
            return Err(PulseError::InvalidBpsSum);
        }

        let remaining = escrow
            .total_amount
            .checked_sub(escrow.released_amount)
            .ok_or(PulseError::ArithmeticOverflow)?;
        let contributor_amt = remaining
            .checked_mul(contributor_bps as i128)
            .ok_or(PulseError::ArithmeticOverflow)?
            / (MAX_BPS as i128);
        let client_refund = remaining
            .checked_sub(contributor_amt)
            .ok_or(PulseError::ArithmeticOverflow)?;

        escrow.released_amount = escrow.total_amount;
        escrow.disputed = false;
        escrow.closed = true;
        env.storage()
            .persistent()
            .set(&DataKey::Escrow(escrow_id), &escrow);

        let token_client = token::Client::new(&env, &escrow.token);
        let contract_addr = env.current_contract_address();
        if contributor_amt > 0 {
            token_client.transfer(&contract_addr, &escrow.contributor, &contributor_amt);
        }
        if client_refund > 0 {
            token_client.transfer(&contract_addr, &escrow.client, &client_refund);
        }

        env.events().publish(
            (symbol_short!("escrow"), symbol_short!("resolved"), escrow_id),
            (contributor_amt, client_refund),
        );
        Ok((contributor_amt, client_refund))
    }

    /// Execute an atomic 1-TX multi-contributor revenue split verifying exact 10,000 BPS sum (0 dust lost).
    pub fn execute_split(
        env: Env,
        payer: Address,
        token: Address,
        total_amount: i128,
        recipients: Vec<SplitRecipient>,
    ) -> Result<Vec<i128>, PulseError> {
        payer.require_auth();
        if total_amount <= 0 {
            return Err(PulseError::InvalidAmount);
        }
        let count = recipients.len();
        if count == 0 {
            return Err(PulseError::EmptyRecipients);
        }
        if count > MAX_SPLIT_RECIPIENTS {
            return Err(PulseError::TooManyRecipients);
        }

        let mut bps_sum: u32 = 0;
        for i in 0..count {
            let r = recipients.get(i).ok_or(PulseError::EmptyRecipients)?;
            if r.bps == 0 {
                return Err(PulseError::InvalidBpsSum);
            }
            bps_sum = bps_sum
                .checked_add(r.bps)
                .ok_or(PulseError::ArithmeticOverflow)?;
        }
        if bps_sum != MAX_BPS {
            return Err(PulseError::InvalidBpsSum);
        }

        let token_client = token::Client::new(&env, &token);
        let mut distributed: i128 = 0;
        let mut payouts: Vec<i128> = Vec::new(&env);

        for i in 0..count {
            let r = recipients.get(i).ok_or(PulseError::EmptyRecipients)?;
            let share = if i + 1 == count {
                // Exact conservation: last recipient absorbs any 1-stroop rounding dust so sum == total_amount
                total_amount
                    .checked_sub(distributed)
                    .ok_or(PulseError::ArithmeticOverflow)?
            } else {
                total_amount
                    .checked_mul(r.bps as i128)
                    .ok_or(PulseError::ArithmeticOverflow)?
                    / (MAX_BPS as i128)
            };
            distributed = distributed
                .checked_add(share)
                .ok_or(PulseError::ArithmeticOverflow)?;
            if share > 0 {
                token_client.transfer(&payer, &r.account, &share);
            }
            payouts.push_back(share);
        }

        let splits: u64 = env
            .storage()
            .instance()
            .get(&DataKey::TotalSplitsExecuted)
            .unwrap_or(0);
        let next_splits = splits.checked_add(1).ok_or(PulseError::ArithmeticOverflow)?;
        env.storage()
            .instance()
            .set(&DataKey::TotalSplitsExecuted, &next_splits);
        bump_volume(&env, total_amount)?;

        env.events().publish(
            (symbol_short!("split"), symbol_short!("exec")),
            (payer, total_amount, count),
        );
        Ok(payouts)
    }

    /// Read protocol-wide counters (streams created, escrows created, splits executed, total volume stroops).
    pub fn protocol_stats(env: Env) -> (u64, u64, u64, i128) {
        let next_stream: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextStreamId)
            .unwrap_or(1);
        let next_escrow: u64 = env
            .storage()
            .instance()
            .get(&DataKey::NextEscrowId)
            .unwrap_or(1);
        let splits: u64 = env
            .storage()
            .instance()
            .get(&DataKey::TotalSplitsExecuted)
            .unwrap_or(0);
        let volume: i128 = env
            .storage()
            .instance()
            .get(&DataKey::TotalVolumeStroops)
            .unwrap_or(0);
        (
            next_stream.saturating_sub(1),
            next_escrow.saturating_sub(1),
            splits,
            volume,
        )
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::testutils::{Address as _, Ledger};

    fn setup_env() -> (Env, PulseStreamContractClient<'static>, Address, token::StellarAssetClient<'static>, token::Client<'static>) {
        let env = Env::default();
        env.mock_all_auths();
        env.ledger().with_mut(|li| {
            li.timestamp = 1_000;
        });
        let contract_id = env.register(PulseStreamContract, ());
        let client = PulseStreamContractClient::new(&env, &contract_id);
        let token_admin = Address::generate(&env);
        let token_addr = env.register_stellar_asset_contract_v2(token_admin).address();
        let sac = token::StellarAssetClient::new(&env, &token_addr);
        let tok = token::Client::new(&env, &token_addr);
        (env, client, token_addr, sac, tok)
    }

    #[test]
    fn test_stream_cliff_linear_accrual_and_withdraw() {
        let (env, client, token_addr, sac, tok) = setup_env();
        let sender = Address::generate(&env);
        let recipient = Address::generate(&env);
        sac.mint(&sender, &10_000);

        let sid = client.create_stream(&sender, &recipient, &token_addr, &10_000, &1_000, &1_250, &2_000, &true);
        assert_eq!(sid, 1);
        assert_eq!(client.claimable_amount(&sid), 0);

        // Before cliff -> 0 claimable & withdraw fails cleanly
        env.ledger().with_mut(|li| li.timestamp = 1_249);
        assert_eq!(client.claimable_amount(&sid), 0);
        assert_eq!(client.try_withdraw_stream(&sid), Err(Ok(PulseError::NothingClaimable)));

        // At 50% mark -> exactly 5,000 stroops claimable
        env.ledger().with_mut(|li| li.timestamp = 1_500);
        assert_eq!(client.claimable_amount(&sid), 5_000);
        let w1 = client.withdraw_stream(&sid);
        assert_eq!(w1, 5_000);
        assert_eq!(tok.balance(&recipient), 5_000);
        assert_eq!(client.claimable_amount(&sid), 0);

        // After end_ts -> remaining 5,000 withdrawn; total == 10,000
        env.ledger().with_mut(|li| li.timestamp = 2_500);
        let w2 = client.withdraw_stream(&sid);
        assert_eq!(w2, 5_000);
        assert_eq!(tok.balance(&recipient), 10_000);
    }

    #[test]
    fn test_cancel_stream_strict_conservation_invariant() {
        let (env, client, token_addr, sac, tok) = setup_env();
        let sender = Address::generate(&env);
        let recipient = Address::generate(&env);
        sac.mint(&sender, &10_000);

        let sid = client.create_stream(&sender, &recipient, &token_addr, &10_000, &1_000, &1_000, &2_000, &true);
        env.ledger().with_mut(|li| li.timestamp = 1_300);
        assert_eq!(client.withdraw_stream(&sid), 3_000);

        // Cancel at 70% mark -> 4,000 more to recipient (total 7,000), 3,000 refunded to sender
        env.ledger().with_mut(|li| li.timestamp = 1_700);
        let (rec_pay, snd_ref) = client.cancel_stream(&sid);
        assert_eq!(rec_pay, 4_000);
        assert_eq!(snd_ref, 3_000);
        assert_eq!(tok.balance(&recipient), 7_000);
        assert_eq!(tok.balance(&sender), 3_000);
        assert_eq!(tok.balance(&recipient) + tok.balance(&sender), 10_000);
        // Double cancel rejected
        assert_eq!(client.try_cancel_stream(&sid), Err(Ok(PulseError::StreamAlreadyCancelled)));
    }

    #[test]
    fn test_non_cancelable_and_invalid_params_rejected() {
        let (env, client, token_addr, sac, _tok) = setup_env();
        let sender = Address::generate(&env);
        let recipient = Address::generate(&env);
        sac.mint(&sender, &5_000);

        assert_eq!(
            client.try_create_stream(&sender, &sender, &token_addr, &1_000, &1_000, &1_000, &2_000, &true),
            Err(Ok(PulseError::SamePartyInvalid))
        );
        assert_eq!(
            client.try_create_stream(&sender, &recipient, &token_addr, &0, &1_000, &1_000, &2_000, &true),
            Err(Ok(PulseError::InvalidAmount))
        );
        assert_eq!(
            client.try_create_stream(&sender, &recipient, &token_addr, &1_000, &2_000, &2_000, &1_000, &true),
            Err(Ok(PulseError::InvalidTimeWindow))
        );

        let sid = client.create_stream(&sender, &recipient, &token_addr, &5_000, &1_000, &1_000, &2_000, &false);
        assert_eq!(client.try_cancel_stream(&sid), Err(Ok(PulseError::NotCancelable)));
    }

    #[test]
    fn test_milestone_escrow_approve_and_arbiter_dispute_resolution() {
        let (env, client, token_addr, sac, tok) = setup_env();
        let cl = Address::generate(&env);
        let dev = Address::generate(&env);
        let arb = Address::generate(&env);
        sac.mint(&cl, &10_000);

        let milestones = Vec::from_array(&env, [3_000i128, 4_000i128, 3_000i128]);
        let eid = client.create_milestone_escrow(&cl, &dev, &arb, &token_addr, &milestones);
        assert_eq!(eid, 1);

        // Approve milestone 0 (3,000)
        assert_eq!(client.approve_milestone(&eid, &0), 3_000);
        assert_eq!(tok.balance(&dev), 3_000);
        // Duplicate approval rejected
        assert_eq!(client.try_approve_milestone(&eid, &0), Err(Ok(PulseError::MilestoneAlreadyPaid)));

        // Raise dispute -> blocks client approval -> arbiter resolves 50/50 of remaining 7,000
        client.dispute_milestone(&eid, &dev);
        assert_eq!(client.try_approve_milestone(&eid, &1), Err(Ok(PulseError::EscrowDisputed)));
        let (dev_share, cl_refund) = client.resolve_dispute(&eid, &5_000);
        assert_eq!(dev_share, 3_500);
        assert_eq!(cl_refund, 3_500);
        assert_eq!(tok.balance(&dev), 6_500);
        assert_eq!(tok.balance(&cl), 3_500);
        assert_eq!(tok.balance(&dev) + tok.balance(&cl), 10_000);
        assert_eq!(client.get_escrow(&eid).closed, true);
    }

    #[test]
    fn test_atomic_bps_split_conservation_and_validation() {
        let (env, client, token_addr, sac, tok) = setup_env();
        let payer = Address::generate(&env);
        let a = Address::generate(&env);
        let b = Address::generate(&env);
        let c = Address::generate(&env);
        sac.mint(&payer, &10_001);

        // Bad BPS sum (!= 10000) rejected
        let bad = Vec::from_array(
            &env,
            [
                SplitRecipient { account: a.clone(), bps: 5_000 },
                SplitRecipient { account: b.clone(), bps: 4_000 },
            ],
        );
        assert_eq!(client.try_execute_split(&payer, &token_addr, &10_000, &bad), Err(Ok(PulseError::InvalidBpsSum)));

        // Odd amount 10,001 split 3333 / 3333 / 3334 -> zero dust lost!
        let recs = Vec::from_array(
            &env,
            [
                SplitRecipient { account: a.clone(), bps: 3_333 },
                SplitRecipient { account: b.clone(), bps: 3_333 },
                SplitRecipient { account: c.clone(), bps: 3_334 },
            ],
        );
        let payouts = client.execute_split(&payer, &token_addr, &10_001, &recs);
        assert_eq!(payouts.len(), 3);
        assert_eq!(tok.balance(&a) + tok.balance(&b) + tok.balance(&c), 10_001);
        assert_eq!(tok.balance(&payer), 0);

        let (_s, _e, splits, vol) = client.protocol_stats();
        assert_eq!(splits, 1);
        assert_eq!(vol, 10_001);
    }
}
