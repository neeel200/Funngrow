// POST /api/wallet/withdraw
// headers: Authorization (auth middleware sets req.user)
//          Idempotency-Key: UUID the app generates once per withdrawal and reuses on every retry
// body:    { amount }  integer minor units (paise)

// any data validation library, I am using Zod
const { z } = require('zod'); // for request body validation

const MAX_WITHDRAWAL = 10_000_000; // some limit for withdrawl its in paise
const INSUFFICIENT_BALANCE = 'insufficient balance';

const withdrawSchema = z.object({
  amount: z.number().int().positive().max(MAX_WITHDRAWAL),
  idempotencyKey: z.string().min(16).max(128),
}).strict();

async function withdraw(req, res) {
  const userId = req.user.id; // identity comes from the session not from the body

  const parsed = withdrawSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'invalid request', issues: parsed.error.issues });
  }
  const { amount, idempotencyKey } = parsed.data;

  // Parallel requests
  const [existing, user] = await Promise.all([
    Withdrawals.findOne({ userId, idempotencyKey }),
    Users.findOne({ _id: userId }, { bankAccount: 1 } ),
  ]);

  // A retry of a request we already processed gets the original result, no new money movement.
  if (existing) return replay(existing, amount, res);
  if (!user) return res.status(404).json({ error: 'user not found' });
  if (!user.bankAccount) return res.status(400).json({ error: 'no bank account on file' });

  const now = new Date();
  let withdrawalId;
  let balanceAfter;

  const session = client.startSession();
  try {
    // Atomic Updates with transaction
    await session.withTransaction(async () => {
      ({ insertedId: withdrawalId } = await Withdrawals.insertOne({
        userId,
        idempotencyKey,
        amount,
        bankAccount: user.bankAccount,
        status: 'pending',
        attempts: 0,
        createdAt: now,
        updatedAt: now,
      }, { session }));

      // Check and debit in one atomic operation

      const wallet = await Wallets.findOneAndUpdate(
        { userId, balance: { $gte: amount } },
        { $inc: { balance: -amount } },
        { session, returnDocument: 'after' }
      );
      if (!wallet) throw new Error(INSUFFICIENT_BALANCE);
      balanceAfter = wallet.balance;

      await Ledger.insertOne({
        userId,
        type: 'withdrawal',
        amount,
        withdrawalId,
        balanceAfter,
        createdAt: now,
      }, { session });

      // Queue the payout job to the worker (written below as "processPayout")
      await payoutQueue.enqueue({ withdrawalId, enqueuedAt: Date.now() });
    });
  } catch (e) {
    throw e;
  } finally {
    await session.endSession();
  }

  return res.status(202).json({ ok: true, withdrawalId, status: 'pending', balance: balanceAfter });
}

async function replay(w, amount, res) {
  if (w.amount !== amount) {
    return res.status(422).json({ error: 'Idempotency-Key already used with a different amount' });
  }
  const wallet = await Wallets.findOne({ userId: w.userId }, { projection: { balance: 1 } });
  return res.status(202).json({ ok: true, withdrawalId: w._id, status: w.status, balance: wallet.balance });
}


// ------------ Worker Function (QUEUED processing) ------------
const COMMIT_WINDOW_MS = 2 * 60 * 1000;

async function processPayout(withdrawalId, enqueuedAt) {
  const w = await Withdrawals.findOneAndUpdate(
    { _id: withdrawalId, status: { $in: ['pending', 'processing'] } },
    { $set: { status: 'processing', updatedAt: new Date() }, $inc: { attempts: 1 } }
  );
  if (!w) {
    const exists = await Withdrawals.findOne({ _id: withdrawalId }, { projection: { _id: 1 } });
    if (exists) return; // already submitted, paid or failed
    if (Date.now() - enqueuedAt < COMMIT_WINDOW_MS) {
      throw new Error('withdrawal not committed yet'); // queue retries later
    }
    return; // aborted attempt: no row, no debit, nothing to pay
  }

  let result;
  try {

    result = await gateway.createPayout({
      account: w.bankAccount,
      amount: w.amount,
      reference: String(w._id),
      idempotencyKey: String(w._id), // most of the gateways support this
    });
  } catch (e) {
    // Provider rejected the payout therfore mark failed and refund, so wallet and ledger stay in sync.
    if (isDefinitiveRejection(e)) return failAndRefund(w, e.message);
    throw e;
  }

  // lets just mark as submitted and let the webhook move money to PAID status 
  await Withdrawals.updateOne(
    { _id: w._id, status: 'processing' }, 
    { $set: { status: 'submitted', gatewayPayoutId: result.id, updatedAt: new Date() } }
  );
}

async function failAndRefund(w, reason) {
  const session = client.startSession();
  try {
    await session.withTransaction(async () => {
      const r = await Withdrawals.updateOne(
        { _id: w._id, status: { $in: ['processing', 'submitted'] } },
        { $set: { status: 'failed', failureReason: reason, updatedAt: new Date() } },
        { session }
      );
      if (r.modifiedCount === 0) return;

      const wallet = await Wallets.findOneAndUpdate(
        { userId: w.userId },
        { $inc: { balance: w.amount } },
        { session, returnDocument: 'after' }
      );
      await Ledger.insertOne({
        userId: w.userId,
        type: 'withdrawal_reversal',
        amount: w.amount,
        withdrawalId: w._id,
        balanceAfter: wallet.balance,
        createdAt: new Date(),
      }, { session });
    });
  } finally {
    await session.endSession();
  }
}



// Gateway-specific: true only for errors where the gateway guarantees no money moved
// (invalid IFSC, closed account, failed validation). Adapt to the gateway's error contract.
function isDefinitiveRejection(e) {
  return e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 409 && e.status !== 429;
}

module.exports = { withdraw, processPayout };