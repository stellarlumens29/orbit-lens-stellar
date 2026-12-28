//! Orbit Guard Policy — custom Soroban enforcement contract.
//!
//! The live hackathon enforcement proof is classic multisig threshold
//! (agent-only payment rejected `op_bad_auth`, guard co-sign settles).
//! This contract is the Soroban-native version of the same policy:
//! an admin sets per-agent caps + payee allowlist + pause/kill switch,
//! and `authorize` is the only path that records spend — a payment the
//! policy denies (including one above the approval threshold, which
//! needs `authorize_approved` with admin auth) errors before any state
//! changes, so a facilitator that requires a successful authorize call
//! cannot settle a denied or unapproved payment.
//! Amounts are i128 base units (USDC stroops, 7 decimals). Cap 0 = deny-all.
#![no_std]
use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, BytesN, Env, Vec};

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Paused = 3,
    AgentKilled = 4,
    PayeeNotAllowlisted = 5,
    PerCallCapExceeded = 6,
    DailyCapExceeded = 7,
    InvalidAmount = 8,
    InvalidPolicy = 9,
    DuplicateNonce = 10,
    NeedsApproval = 11,
    SelfPayment = 12,
    SameAdmin = 13,
    Expired = 14,
    InvalidBinding = 15,
}

// Storage TTL: instance + persistent entries archive if never extended,
// which would brick the policy (and strand nonce/spend records).
// Extend on every write path (~30 days at ~5s ledgers).
const TTL_THRESHOLD: u32 = 50_000;
const TTL_EXTEND_TO: u32 = 500_000;
const MAX_ALLOWLIST: u32 = 100;

#[contracttype]
#[derive(Clone)]
pub struct Policy {
    pub per_call_cap: i128,
    pub daily_cap: i128,
    pub approval_above: i128,
    pub allowlist: Vec<Address>,
    pub killed: bool,
}


/// Payment-bound authorization record: the exact transfer terms an
/// `authorize_bound` decision approved. A facilitator must settle
/// only a transfer matching payee+amount+asset before expiry_ledger
/// with this intent hash; anything else was never authorized.
/// NOTE: live mainnet contract predates this entrypoint; binding is
/// enforced only after an owner-ACC redeploy (no deploy in repo).
#[contracttype]
#[derive(Clone)]
pub struct BoundAuthorization {
    pub payee: Address,
    pub amount: i128,
    pub asset: Address,
    pub expiry_ledger: u32,
    pub intent_hash: BytesN<32>,
}

#[contracttype]
pub enum DataKey {
    Admin,
    Paused,
    Policy(Address),
    SpentDay(Address, u64),
    Nonce(Address, u64),
    Bound(Address, u64),
    DecisionCount,
}

#[contract]
pub struct OrbitGuardPolicy;

#[contractimpl]
impl OrbitGuardPolicy {
    pub fn init(env: Env, admin: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Admin) {
            return Err(Error::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &admin);
        env.storage().instance().set(&DataKey::Paused, &false);
        env.storage().instance().set(&DataKey::DecisionCount, &0u64);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(())
    }

    fn admin(env: &Env) -> Result<Address, Error> {
        env.storage().instance().get(&DataKey::Admin).ok_or(Error::NotInitialized)
    }

    pub fn get_admin(env: Env) -> Result<Address, Error> { Self::admin(&env) }

    /// Rotate admin away from any hot facilitator key. Both the
    /// current admin and the incoming admin must authenticate, so a
    /// typo'd or unowned address cannot brick the guard, and the
    /// same address is rejected instead of a no-op "rotation".
    /// NOTE: the live mainnet contract predates this entrypoint and
    /// has no transfer_admin — separating live roles requires a
    /// redeploy with a distinct admin (owner ACC + funds).
    pub fn transfer_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        let current = Self::admin(&env)?;
        current.require_auth();
        if new_admin == current { return Err(Error::SameAdmin); }
        new_admin.require_auth();
        env.storage().instance().set(&DataKey::Admin, &new_admin);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish(("admin_transferred", current), new_admin);
        Ok(())
    }

    pub fn set_policy(env: Env, agent: Address, policy: Policy) -> Result<(), Error> {
        Self::admin(&env)?.require_auth();
        if policy.per_call_cap < 0 || policy.daily_cap < policy.per_call_cap
            || policy.approval_above < 0 || policy.approval_above > policy.per_call_cap {
            return Err(Error::InvalidPolicy);
        }
        if policy.allowlist.len() > MAX_ALLOWLIST {
            return Err(Error::InvalidPolicy);
        }
        for i in 0..policy.allowlist.len() {
            for j in (i + 1)..policy.allowlist.len() {
                if policy.allowlist.get(i) == policy.allowlist.get(j) {
                    return Err(Error::InvalidPolicy);
                }
            }
        }
        let key = DataKey::Policy(agent.clone());
        env.storage().persistent().set(&key, &policy);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish(("policy_set", agent), policy.daily_cap);
        Ok(())
    }

    pub fn set_paused(env: Env, paused: bool) -> Result<(), Error> {
        Self::admin(&env)?.require_auth();
        env.storage().instance().set(&DataKey::Paused, &paused);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish(("paused",), paused);
        Ok(())
    }

    pub fn kill_agent(env: Env, agent: Address) -> Result<(), Error> {
        Self::admin(&env)?.require_auth();
        let mut policy: Policy = env.storage().persistent()
            .get(&DataKey::Policy(agent.clone())).ok_or(Error::NotInitialized)?;
        policy.killed = true;
        let key = DataKey::Policy(agent.clone());
        env.storage().persistent().set(&key, &policy);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish(("agent_killed", agent), true);
        Ok(())
    }

    /// Authorize one payment at or below the approval threshold.
    /// Above the threshold this errors NeedsApproval and records
    /// NOTHING (no spend, no burned nonce): recording spend for a
    /// payment a human has not approved would both consume budget on
    /// rejection and let a facilitator settle it as "authorized".
    /// Approved payments go through `authorize_approved`.
    pub fn authorize(env: Env, agent: Address, payee: Address, amount: i128, nonce: u64)
        -> Result<bool, Error> {
        agent.require_auth();
        Self::authorize_inner(&env, &agent, &payee, amount, nonce, false)
    }

    /// Authorize a payment a human approved: admin (the approver) and
    /// agent both authenticate, all caps/allowlist still apply.
    pub fn authorize_approved(env: Env, agent: Address, payee: Address, amount: i128, nonce: u64)
        -> Result<bool, Error> {
        Self::admin(&env)?.require_auth();
        agent.require_auth();
        Self::authorize_inner(&env, &agent, &payee, amount, nonce, true)
    }

    fn authorize_inner(env: &Env, agent: &Address, payee: &Address,
        amount: i128, nonce: u64, approved: bool) -> Result<bool, Error> {
        if env.storage().instance().get(&DataKey::Paused).unwrap_or(false) {
            return Err(Error::Paused);
        }
        if amount <= 0 { return Err(Error::InvalidAmount); }
        if agent == payee { return Err(Error::SelfPayment); }
        let policy: Policy = env.storage().persistent()
            .get(&DataKey::Policy(agent.clone())).ok_or(Error::NotInitialized)?;
        if policy.killed { return Err(Error::AgentKilled); }
        if !policy.allowlist.contains(payee) { return Err(Error::PayeeNotAllowlisted); }
        if policy.per_call_cap == 0 || amount > policy.per_call_cap {
            return Err(Error::PerCallCapExceeded);
        }
        let needs_approval = amount > policy.approval_above;
        if needs_approval && !approved {
            return Err(Error::NeedsApproval);
        }
        let nonce_key = DataKey::Nonce(agent.clone(), nonce);
        if env.storage().persistent().has(&nonce_key) { return Err(Error::DuplicateNonce); }
        let day = env.ledger().timestamp() / 86_400;
        let spent_key = DataKey::SpentDay(agent.clone(), day);
        let spent: i128 = env.storage().persistent().get(&spent_key).unwrap_or(0);
        if spent.checked_add(amount).map_or(true, |t| t > policy.daily_cap) {
            return Err(Error::DailyCapExceeded);
        }
        env.storage().persistent().set(&nonce_key, &true);
        env.storage().persistent().extend_ttl(&nonce_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        env.storage().persistent().set(&spent_key, &(spent + amount));
        env.storage().persistent().extend_ttl(&spent_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        let policy_key = DataKey::Policy(agent.clone());
        env.storage().persistent().extend_ttl(&policy_key, TTL_THRESHOLD, TTL_EXTEND_TO);
        let count: u64 = env.storage().instance().get(&DataKey::DecisionCount).unwrap_or(0);
        env.storage().instance().set(&DataKey::DecisionCount, &(count + 1));
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        env.events().publish(("authorized", agent.clone(), payee.clone()), (amount, needs_approval));
        Ok(needs_approval)
    }


    /// Authorize bound to exact payment terms (asset + expiry +
    /// intent hash). Validation runs before any state change, so a
    /// rejected binding burns no nonce and records no spend.
    pub fn authorize_bound(env: Env, agent: Address, payee: Address, amount: i128,
        nonce: u64, asset: Address, expiry_ledger: u32, intent_hash: BytesN<32>)
        -> Result<bool, Error> {
        agent.require_auth();
        Self::check_binding(&env, &agent, &asset, expiry_ledger, &intent_hash)?;
        let needs = Self::authorize_inner(&env, &agent, &payee, amount, nonce, false)?;
        let key = DataKey::Bound(agent.clone(), nonce);
        env.storage().persistent().set(&key, &BoundAuthorization {
            payee, amount, asset, expiry_ledger, intent_hash });
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(needs)
    }

    fn check_binding(env: &Env, agent: &Address, asset: &Address,
        expiry_ledger: u32, intent_hash: &BytesN<32>) -> Result<(), Error> {
        let seq = env.ledger().sequence();
        if expiry_ledger < seq { return Err(Error::Expired); }
        // Cap validity window (~58 days) so a stale approval cannot
        // be settled far in the future under changed conditions.
        if expiry_ledger > seq.saturating_add(1_000_000) {
            return Err(Error::InvalidBinding);
        }
        if asset == agent { return Err(Error::InvalidBinding); }
        if intent_hash.to_array() == [0u8; 32] {
            return Err(Error::InvalidBinding);
        }
        Ok(())
    }

    pub fn get_bound(env: Env, agent: Address, nonce: u64)
        -> Option<BoundAuthorization> {
        env.storage().persistent().get(&DataKey::Bound(agent, nonce))
    }

    pub fn get_policy(env: Env, agent: Address) -> Option<Policy> {
        env.storage().persistent().get(&DataKey::Policy(agent))
    }
    pub fn spent_today(env: Env, agent: Address) -> i128 {
        let day = env.ledger().timestamp() / 86_400;
        env.storage().persistent().get(&DataKey::SpentDay(agent, day)).unwrap_or(0)
    }
    pub fn decision_count(env: Env) -> u64 {
        env.storage().instance().get(&DataKey::DecisionCount).unwrap_or(0)
    }
}

#[cfg(test)]
mod test {
    use super::*;
    use soroban_sdk::{testutils::Address as _, Address, Env, Vec};

    fn setup() -> (Env, OrbitGuardPolicyClient<'static>, Address, Address, Address) {
        let env = Env::default();
        env.mock_all_auths();
        let id = env.register(OrbitGuardPolicy, ());
        let client = OrbitGuardPolicyClient::new(&env, &id);
        let admin = Address::generate(&env);
        let agent = Address::generate(&env);
        let payee = Address::generate(&env);
        client.init(&admin);
        let mut allowlist = Vec::new(&env);
        allowlist.push_back(payee.clone());
        client.set_policy(&agent, &Policy {
            per_call_cap: 5_000_000, daily_cap: 50_000_000,
            approval_above: 2_500_000, allowlist, killed: false,
        });
        (env, client, admin, agent, payee)
    }

    #[test]
    fn allow_and_approval_threshold() {
        let (_env, client, _admin, agent, payee) = setup();
        assert_eq!(client.authorize(&agent, &payee, &1_000_000, &1), false);
        // Above approval threshold: authorize errors and records nothing.
        assert!(client.try_authorize(&agent, &payee, &3_000_000, &2).is_err());
        assert_eq!(client.spent_today(&agent), 1_000_000);
        assert_eq!(client.decision_count(), 1);
        // Human-approved path records it (same nonce still usable).
        assert_eq!(client.authorize_approved(&agent, &payee, &3_000_000, &2), true);
        assert_eq!(client.spent_today(&agent), 4_000_000);
        assert_eq!(client.decision_count(), 2);
    }

    #[test]
    fn transfer_admin_rotates_and_rejects_same() {
        let (env, client, admin, agent, payee) = setup();
        assert_eq!(client.get_admin(), admin);
        assert!(client.try_transfer_admin(&admin).is_err());
        let fresh = Address::generate(&env);
        client.transfer_admin(&fresh);
        assert_eq!(client.get_admin(), fresh);
        // Policy survives rotation; approved path still works.
        assert_eq!(client.authorize_approved(&agent, &payee, &3_000_000, &42), true);
    }

    #[test]
    fn deny_paths_record_nothing() {
        let (env, client, _admin, agent, payee) = setup();
        let stranger = Address::generate(&env);
        assert!(client.try_authorize(&agent, &stranger, &1_000_000, &1).is_err());
        assert!(client.try_authorize(&agent, &payee, &6_000_000, &2).is_err());
        assert!(client.try_authorize(&agent, &payee, &0, &3).is_err());
        assert!(client.try_authorize(&agent, &agent, &1_000_000, &4).is_err()); // self-payment
        assert_eq!(client.spent_today(&agent), 0);
        assert_eq!(client.decision_count(), 0);
    }

    #[test]
    fn replay_daily_cap_pause_and_kill() {
        let (_env, client, _admin, agent, payee) = setup();
        client.authorize_approved(&agent, &payee, &5_000_000, &7);
        assert!(client.try_authorize_approved(&agent, &payee, &1_000_000, &7).is_err()); // nonce replay
        for n in 8..17 { client.authorize_approved(&agent, &payee, &5_000_000, &n); }
        assert!(client.try_authorize_approved(&agent, &payee, &1, &99).is_err()); // daily cap
        client.set_paused(&true);
        assert!(client.try_authorize(&agent, &payee, &1, &100).is_err());
        client.set_paused(&false);
        client.kill_agent(&agent);
        assert!(client.try_authorize(&agent, &payee, &1, &101).is_err());
    }

    #[test]
    fn authorize_bound_records_exact_terms_and_rejects_bad_binding() {
        let (env, client, _admin, agent, payee) = setup();
        let asset = Address::generate(&env);
        let hash = BytesN::from_array(&env, &[7u8; 32]);
        use soroban_sdk::testutils::Ledger as _;
        env.ledger().set_sequence_number(1000);
        let seq = env.ledger().sequence();
        // Expired, zero-hash and agent-as-asset bindings record nothing.
        assert!(client.try_authorize_bound(&agent, &payee, &1_000_000, &1,
            &asset, &seq.saturating_sub(1), &hash).is_err());
        assert!(client.try_authorize_bound(&agent, &payee, &1_000_000, &1,
            &asset, &(seq + 100), &BytesN::from_array(&env, &[0u8; 32])).is_err());
        assert!(client.try_authorize_bound(&agent, &payee, &1_000_000, &1,
            &agent, &(seq + 100), &hash).is_err());
        assert_eq!(client.spent_today(&agent), 0);
        assert!(client.get_bound(&agent, &1).is_none());
        // Valid binding records exact terms; nonce replay then fails.
        assert_eq!(client.authorize_bound(&agent, &payee, &1_000_000, &1,
            &asset, &(seq + 100), &hash), false);
        let bound = client.get_bound(&agent, &1).unwrap();
        assert_eq!(bound.payee, payee);
        assert_eq!(bound.amount, 1_000_000);
        assert_eq!(bound.asset, asset);
        assert_eq!(bound.expiry_ledger, seq + 100);
        assert_eq!(bound.intent_hash, hash);
        assert!(client.try_authorize_bound(&agent, &payee, &1_000_000, &1,
            &asset, &(seq + 100), &hash).is_err());
    }
}
