#![no_std]
use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, BytesN, Env, Vec};

#[contracterror]
#[derive(Copy, Clone, Eq, PartialEq)]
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

const TTL_THRESHOLD: u32 = 50_000;
const TTL_EXTEND_TO: u32 = 500_000;
const MAX_ALLOWLIST: u32 = 100;

#[contracttype]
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

type Key = (u32, Address, u64);

#[contract]
pub struct OrbitGuardPolicy;

#[contractimpl]
impl OrbitGuardPolicy {
    pub fn init(env: Env, admin: Address) -> Result<(), Error> {
        if env.storage().instance().has(&1u32) {
            return Err(Error::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&1u32, &admin);
        Self::i_set(&env, 2, 0);
        Self::i_set(&env, 3, 0);
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(())
    }

    #[inline(never)]
    fn i_get(env: &Env, key: u32) -> i128 {
        env.storage().instance().get(&key).unwrap_or(0)
    }
    #[inline(never)]
    fn i_set(env: &Env, key: u32, value: i128) {
        env.storage().instance().set(&key, &value);
    }
    #[inline(never)]
    fn p_get(env: &Env, key: &Key) -> i128 {
        env.storage().persistent().get(key).unwrap_or(0)
    }
    #[inline(never)]
    fn p_set(env: &Env, key: &Key, value: i128) {
        env.storage().persistent().set(key, &value);
        env.storage().persistent().extend_ttl(key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    #[inline(never)]
    fn load_policy(env: &Env, agent: &Address) -> Option<Policy> {
        env.storage().persistent().get(&(4u32, agent.clone(), 0u64))
    }
    #[inline(never)]
    fn store_policy(env: &Env, agent: Address, policy: &Policy) {
        let key = (4u32, agent, 0u64);
        env.storage().persistent().set(&key, policy);
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    #[inline(never)]
    fn require_admin(env: &Env) -> Result<(), Error> {
        let admin: Address = env.storage().instance().get(&1u32)
            .ok_or(Error::NotInitialized)?;
        admin.require_auth();
        Ok(())
    }
    #[inline(never)]
    fn extend_instance(env: &Env) {
        env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
    }

    pub fn get_admin(env: Env) -> Result<Address, Error> {
        env.storage().instance().get(&1u32).ok_or(Error::NotInitialized)
    }

    pub fn transfer_admin(env: Env, new_admin: Address) -> Result<(), Error> {
        let current: Address = env.storage().instance().get(&1u32).ok_or(Error::NotInitialized)?;
        current.require_auth();
        if new_admin == current { return Err(Error::SameAdmin); }
        new_admin.require_auth();
        env.storage().instance().set(&1u32, &new_admin);
        Self::extend_instance(&env);
        Ok(())
    }

    pub fn set_policy(env: Env, agent: Address, policy: Policy) -> Result<(), Error> {
        Self::require_admin(&env)?;
        if policy.per_call_cap < 0 || policy.daily_cap < policy.per_call_cap
            || policy.approval_above < 0 || policy.approval_above > policy.per_call_cap
            || policy.allowlist.len() > MAX_ALLOWLIST {
            return Err(Error::InvalidPolicy);
        }
        let n = policy.allowlist.len();
        for i in 0..n {
            for j in (i + 1)..n {
                if policy.allowlist.get_unchecked(i) == policy.allowlist.get_unchecked(j) {
                    return Err(Error::InvalidPolicy);
                }
            }
        }
        Self::store_policy(&env, agent, &policy);
        Self::extend_instance(&env);
        Ok(())
    }

    pub fn set_paused(env: Env, paused: bool) -> Result<(), Error> {
        Self::require_admin(&env)?;
        Self::i_set(&env, 2, paused as i128);
        Self::extend_instance(&env);
        Ok(())
    }

    pub fn kill_agent(env: Env, agent: Address) -> Result<(), Error> {
        Self::require_admin(&env)?;
        let mut policy = Self::load_policy(&env, &agent).ok_or(Error::NotInitialized)?;
        policy.killed = true;
        Self::store_policy(&env, agent, &policy);
        Ok(())
    }

    pub fn authorize(env: Env, agent: Address, payee: Address, amount: i128, nonce: u64)
        -> Result<bool, Error> {
        agent.require_auth();
        Self::authorize_inner(&env, &agent, &payee, amount, nonce, false)
    }

    pub fn authorize_approved(env: Env, agent: Address, payee: Address, amount: i128, nonce: u64)
        -> Result<bool, Error> {
        Self::require_admin(&env)?;
        agent.require_auth();
        Self::authorize_inner(&env, &agent, &payee, amount, nonce, true)
    }

    fn authorize_inner(env: &Env, agent: &Address, payee: &Address,
        amount: i128, nonce: u64, approved: bool) -> Result<bool, Error> {
        if Self::i_get(env, 2) != 0 {
            return Err(Error::Paused);
        }
        if amount <= 0 { return Err(Error::InvalidAmount); }
        if agent == payee { return Err(Error::SelfPayment); }
        let policy = Self::load_policy(env, agent).ok_or(Error::NotInitialized)?;
        if policy.killed { return Err(Error::AgentKilled); }
        if !policy.allowlist.contains(payee) { return Err(Error::PayeeNotAllowlisted); }
        if amount > policy.per_call_cap {
            return Err(Error::PerCallCapExceeded);
        }
        let needs_approval = amount > policy.approval_above;
        if needs_approval && !approved {
            return Err(Error::NeedsApproval);
        }
        let nonce_key = (5u32, agent.clone(), nonce);
        if env.storage().persistent().has(&nonce_key) { return Err(Error::DuplicateNonce); }
        let day = env.ledger().timestamp() / 86_400;
        let spent_key = (6u32, agent.clone(), day);
        let spent = Self::p_get(env, &spent_key);
        if amount > policy.daily_cap - spent {
            return Err(Error::DailyCapExceeded);
        }
        Self::p_set(env, &nonce_key, 1);
        Self::p_set(env, &spent_key, spent + amount);
        env.storage().persistent()
            .extend_ttl(&(4u32, agent.clone(), 0u64), TTL_THRESHOLD, TTL_EXTEND_TO);
        Self::i_set(env, 3, Self::i_get(env, 3) + 1);
        Self::extend_instance(env);
        Ok(needs_approval)
    }


    pub fn authorize_bound(env: Env, agent: Address, payee: Address, amount: i128,
        nonce: u64, asset: Address, expiry_ledger: u32, intent_hash: BytesN<32>)
        -> Result<bool, Error> {
        agent.require_auth();
        let seq = env.ledger().sequence();
        if expiry_ledger < seq { return Err(Error::Expired); }
        if expiry_ledger > seq.saturating_add(1_000_000)
            || asset == agent || intent_hash.to_array() == [0u8; 32] {
            return Err(Error::InvalidBinding);
        }
        let needs = Self::authorize_inner(&env, &agent, &payee, amount, nonce, false)?;
        let key = (7u32, agent, nonce);
        env.storage().persistent().set(&key, &BoundAuthorization {
            payee, amount, asset, expiry_ledger, intent_hash });
        env.storage().persistent().extend_ttl(&key, TTL_THRESHOLD, TTL_EXTEND_TO);
        Ok(needs)
    }

    pub fn get_bound(env: Env, agent: Address, nonce: u64)
        -> Option<BoundAuthorization> {
        env.storage().persistent().get(&(7u32, agent, nonce))
    }

    pub fn get_policy(env: Env, agent: Address) -> Option<Policy> {
        Self::load_policy(&env, &agent)
    }
    pub fn spent_today(env: Env, agent: Address) -> i128 {
        let day = env.ledger().timestamp() / 86_400;
        Self::p_get(&env, &(6u32, agent, day))
    }
    pub fn decision_count(env: Env) -> u64 {
        Self::i_get(&env, 3) as u64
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
