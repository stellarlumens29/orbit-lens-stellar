//! Orbit Guard Policy — custom Soroban enforcement contract.
//!
//! The live hackathon enforcement proof is classic multisig threshold
//! (agent-only payment rejected `op_bad_auth`, guard co-sign settles).
//! This contract is the Soroban-native version of the same policy:
//! an admin sets per-agent caps + payee allowlist + pause/kill switch,
//! and `authorize` is the only path that records spend — a payment the
//! policy denies panics before any state changes, so a facilitator that
//! requires a successful `authorize` call cannot settle it.
//! Amounts are i128 base units (USDC stroops, 7 decimals). Cap 0 = deny-all.
#![no_std]
use soroban_sdk::{contract, contracterror, contractimpl, contracttype, Address, Env, Vec};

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
}

#[contracttype]
#[derive(Clone)]
pub struct Policy {
    pub per_call_cap: i128,
    pub daily_cap: i128,
    pub approval_above: i128,
    pub allowlist: Vec<Address>,
    pub killed: bool,
}

#[contracttype]
pub enum DataKey {
    Admin,
    Paused,
    Policy(Address),
    SpentDay(Address, u64),
    Nonce(Address, u64),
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
        Ok(())
    }

    fn admin(env: &Env) -> Result<Address, Error> {
        env.storage().instance().get(&DataKey::Admin).ok_or(Error::NotInitialized)
    }

    pub fn set_policy(env: Env, agent: Address, policy: Policy) -> Result<(), Error> {
        Self::admin(&env)?.require_auth();
        if policy.per_call_cap < 0 || policy.daily_cap < policy.per_call_cap
            || policy.approval_above < 0 || policy.approval_above > policy.per_call_cap {
            return Err(Error::InvalidPolicy);
        }
        env.storage().persistent().set(&DataKey::Policy(agent.clone()), &policy);
        env.events().publish(("policy_set", agent), policy.daily_cap);
        Ok(())
    }

    pub fn set_paused(env: Env, paused: bool) -> Result<(), Error> {
        Self::admin(&env)?.require_auth();
        env.storage().instance().set(&DataKey::Paused, &paused);
        env.events().publish(("paused",), paused);
        Ok(())
    }

    pub fn kill_agent(env: Env, agent: Address) -> Result<(), Error> {
        Self::admin(&env)?.require_auth();
        let mut policy: Policy = env.storage().persistent()
            .get(&DataKey::Policy(agent.clone())).ok_or(Error::NotInitialized)?;
        policy.killed = true;
        env.storage().persistent().set(&DataKey::Policy(agent.clone()), &policy);
        env.events().publish(("agent_killed", agent), true);
        Ok(())
    }

    /// Authorize one payment. Returns true when human approval is required
    /// (amount above approval threshold), false for straight ALLOW.
    /// Any DENY panics with a typed error and records nothing.
    pub fn authorize(env: Env, agent: Address, payee: Address, amount: i128, nonce: u64)
        -> Result<bool, Error> {
        agent.require_auth();
        if env.storage().instance().get(&DataKey::Paused).unwrap_or(false) {
            return Err(Error::Paused);
        }
        if amount <= 0 { return Err(Error::InvalidAmount); }
        let policy: Policy = env.storage().persistent()
            .get(&DataKey::Policy(agent.clone())).ok_or(Error::NotInitialized)?;
        if policy.killed { return Err(Error::AgentKilled); }
        if !policy.allowlist.contains(&payee) { return Err(Error::PayeeNotAllowlisted); }
        if policy.per_call_cap == 0 || amount > policy.per_call_cap {
            return Err(Error::PerCallCapExceeded);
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
        env.storage().persistent().set(&spent_key, &(spent + amount));
        let count: u64 = env.storage().instance().get(&DataKey::DecisionCount).unwrap_or(0);
        env.storage().instance().set(&DataKey::DecisionCount, &(count + 1));
        let needs_approval = amount > policy.approval_above;
        env.events().publish(("authorized", agent, payee), (amount, needs_approval));
        Ok(needs_approval)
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
        assert_eq!(client.authorize(&agent, &payee, &3_000_000, &2), true);
        assert_eq!(client.spent_today(&agent), 4_000_000);
        assert_eq!(client.decision_count(), 2);
    }

    #[test]
    fn deny_paths_record_nothing() {
        let (env, client, _admin, agent, payee) = setup();
        let stranger = Address::generate(&env);
        assert!(client.try_authorize(&agent, &stranger, &1_000_000, &1).is_err());
        assert!(client.try_authorize(&agent, &payee, &6_000_000, &2).is_err());
        assert!(client.try_authorize(&agent, &payee, &0, &3).is_err());
        assert_eq!(client.spent_today(&agent), 0);
        assert_eq!(client.decision_count(), 0);
    }

    #[test]
    fn replay_daily_cap_pause_and_kill() {
        let (_env, client, _admin, agent, payee) = setup();
        client.authorize(&agent, &payee, &5_000_000, &7);
        assert!(client.try_authorize(&agent, &payee, &1_000_000, &7).is_err()); // nonce replay
        for n in 8..17 { client.authorize(&agent, &payee, &5_000_000, &n); }
        assert!(client.try_authorize(&agent, &payee, &1, &99).is_err()); // daily cap
        client.set_paused(&true);
        assert!(client.try_authorize(&agent, &payee, &1, &100).is_err());
        client.set_paused(&false);
        client.kill_agent(&agent);
        assert!(client.try_authorize(&agent, &payee, &1, &101).is_err());
    }
}
