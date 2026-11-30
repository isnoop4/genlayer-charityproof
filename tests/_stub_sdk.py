"""A tiny stand-in for the GenLayer SDK, for logic tests only.

It lets tests/test_logic.py import contracts/charityproof.py with plain
`python3` (no GenVM, no gltest, no network). Two things are tested this
way:

  1. the module-level pure functions (sanitising, phrase scan, URL and
     campaign validation, rubric validation, verdict derivation, the
     validator's agreement rule, phase computation, refund arithmetic);
  2. the contract class itself, run against a small simulated world
     (`World`): a sender, a value sent with the call, a clock, web pages,
     LLM answers, and a ledger of balances so that every wei sent in and
     out of the contract is accounted for.

It is NOT GenVM. Storage is plain Python objects, a failed call is rolled
back by restoring a copy of the contract's fields, and "consensus" is the
leader function run once, with the validator function kept so a test can
run it afterwards against other mocked answers. The same contract is also
exercised on the real GenLayer SDK by tests/test_charityproof.py.
"""
import copy
import importlib.util
import sys
import types
import typing
from pathlib import Path

CONTRACT = Path(__file__).resolve().parent.parent / "contracts" / "charityproof.py"
CONTRACT_ADDRESS = "0x" + "cc" * 20


class u256(int):
    pass


class Address:
    def __init__(self, value):
        if isinstance(value, Address):
            value = value.as_bytes
        if isinstance(value, str):
            value = bytes.fromhex(value[2:] if value.startswith("0x") else value)
        self.as_bytes = bytes(value)

    @property
    def as_hex(self) -> str:
        return "0x" + self.as_bytes.hex()


class TreeMap(dict):
    def __class_getitem__(cls, item):
        return typing.Annotated[cls, item]


class UserError(Exception):
    pass


class Return:
    """What a validator function receives: the leader's result."""
    def __init__(self, calldata):
        self.calldata = calldata


def _mark(**flags):
    def decorator(fn):
        for name, value in flags.items():
            setattr(fn, name, value)
        return fn
    return decorator


class _Write:
    """gl.public.write and gl.public.write.payable."""
    def __call__(self, fn):
        return _mark(_public=True, _readonly=False, _payable=False)(fn)

    def payable(self, fn):
        return _mark(_public=True, _readonly=False, _payable=True)(fn)


class World:
    """The simulated chain around one contract instance."""

    def __init__(self):
        self.sender = None
        self.value = 0
        self.now = 1_800_000_000
        self.pages = {}            # url -> text; a missing url raises (unreachable)
        self.llm_answer = None     # str / dict, or an Exception instance to raise
        self.balances = {}         # hex address -> wei
        self.transfers = []        # (to hex, wei), in order
        self.validators = []       # (leader result, validator fn) per run_nondet call
        self.in_nondet = False
        self.web_calls = 0
        self.llm_calls = 0

    # -- what the contract sees ----------------------------------------
    @property
    def message(self):
        return types.SimpleNamespace(
            sender_address=Address(self.sender), value=u256(self.value),
            contract_address=Address(CONTRACT_ADDRESS))

    def render(self, url, mode="text", **_):
        if not self.in_nondet:
            raise RuntimeError("web access outside the non-deterministic block")
        self.web_calls += 1
        if url not in self.pages:
            raise RuntimeError("fetch failed: " + url)
        return self.pages[url]

    def exec_prompt(self, prompt, **_):
        if not self.in_nondet:
            raise RuntimeError("LLM access outside the non-deterministic block")
        self.llm_calls += 1
        self.last_prompt = prompt
        if isinstance(self.llm_answer, Exception):
            raise self.llm_answer
        if self.llm_answer is None:
            raise RuntimeError("no LLM answer mocked")
        return self.llm_answer

    def run_nondet_unsafe(self, leader, validator):
        self.in_nondet = True
        try:
            result = leader()
        finally:
            self.in_nondet = False
        self.validators.append((result, validator))
        return result

    def evm_contract_interface(self, declaration):
        """gl.evm.contract_interface: the proxy for an account or EVM
        contract on the chain layer. Only emit_transfer() is modelled."""
        world = self

        def factory(address):
            return world.get_contract_at(address)
        return factory

    def get_contract_at(self, address):
        world = self
        target = Address(address).as_hex

        class _Proxy:
            def emit_transfer(self, *, value, on="finalized"):
                if int(value) <= 0:
                    raise ValueError("value must be greater than 0 for emit_transfer")
                held = world.balances.get(CONTRACT_ADDRESS, 0)
                if int(value) > held:
                    raise AssertionError("contract tried to send %d wei but holds %d" % (int(value), held))
                world.balances[CONTRACT_ADDRESS] = held - int(value)
                world.balances[target] = world.balances.get(target, 0) + int(value)
                world.transfers.append((target, int(value)))

        return _Proxy()

    # -- what a test does ----------------------------------------------
    def call(self, contract, method, *args, sender, value=0):
        """Call a public method as `sender`, sending `value` wei. A raised
        error rolls back the contract's fields, the balances and the
        transfer log, like a reverted transaction."""
        fn = getattr(type(contract), method)
        if not getattr(fn, "_public", False):
            raise AssertionError(method + " is not public")
        if value and not getattr(fn, "_payable", False):
            raise UserError("method is not payable")
        saved_fields = copy.deepcopy(contract.__dict__)
        saved_balances = dict(self.balances)
        saved_transfers = list(self.transfers)
        self.sender = sender
        self.value = value
        if value:
            self.balances[sender] = self.balances.get(sender, 0) - value
            self.balances[CONTRACT_ADDRESS] = self.balances.get(CONTRACT_ADDRESS, 0) + value
        try:
            return fn(contract, *args)
        except Exception:
            contract.__dict__.clear()
            contract.__dict__.update(saved_fields)
            self.balances = saved_balances
            self.transfers = saved_transfers
            raise
        finally:
            self.value = 0

    def run_validator(self, leader_result=None, index=-1):
        """Run the validator of an earlier judge() against the current
        mocks; optionally against another leader result."""
        stored, validator = self.validators[index]
        self.in_nondet = True
        try:
            return validator(Return(stored if leader_result is None else leader_result))
        finally:
            self.in_nondet = False

    def held(self) -> int:
        return self.balances.get(CONTRACT_ADDRESS, 0)


def load(world=None):
    """Import the contract module against this stub and return it. With a
    `world`, the module's clock, message, web, LLM and transfers go
    through it."""
    world = world or World()
    class _GL(types.SimpleNamespace):
        @property
        def message(self):
            return world.message

    gl = _GL(
        Contract=object,
        public=types.SimpleNamespace(view=_mark(_public=True, _readonly=True, _payable=False), write=_Write()),
        vm=types.SimpleNamespace(UserError=UserError, Return=Return, run_nondet_unsafe=world.run_nondet_unsafe),
        nondet=types.SimpleNamespace(
            exec_prompt=world.exec_prompt,
            web=types.SimpleNamespace(render=world.render)),
        get_contract_at=world.get_contract_at,
        evm=types.SimpleNamespace(contract_interface=world.evm_contract_interface),
    )
    stub = types.ModuleType("genlayer")
    stub.gl = gl
    stub.u256 = u256
    stub.Address = Address
    stub.TreeMap = TreeMap
    stub.__all__ = ["gl", "u256", "Address", "TreeMap"]

    previous = sys.modules.get("genlayer")
    sys.modules["genlayer"] = stub
    try:
        spec = importlib.util.spec_from_file_location("charityproof_under_test", CONTRACT)
        module = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(module)
    finally:
        if previous is None:
            del sys.modules["genlayer"]
        else:
            sys.modules["genlayer"] = previous
    module.now_ts = lambda: world.now          # the contract's clock is the world's
    module.WORLD = world
    return module


def deploy(module, *args):
    """Create the contract object the way storage would: every TreeMap
    field starts empty, then __init__ runs."""
    cls = module.CharityProof
    contract = cls.__new__(cls)
    for name, hint in cls.__annotations__.items():
        origin = getattr(hint, "__origin__", None)
        if origin is TreeMap:
            setattr(contract, name, TreeMap())
    contract.__init__(*args)
    return contract
