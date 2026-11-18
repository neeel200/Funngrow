
// Collections:- pointsAccounts, pointLots, conversionRates


// pointsAccounts                          one per user; every conversion and expiry updates it
//   _id:            ObjectId
//   userId:         ObjectId
//   balance:        Int                   spendable points = sum of pointLots.remaining
//   updatedAt:      Date
//
// pointLots                               one per award
//   _id:            ObjectId
//   userId:         ObjectId
//   source:         String                'project' | 'promotion'
//   sourceId:       ObjectId              completed projectId, or the promotion award event id
//   points:         Int                   awarded
//   converted:      Int                   converted to cash so far
//   lastConvertedAt: Date                 exact only if a lot is converted at most once; if it is
//                                         converted across months, the report puts all of `converted`
//                                         in the month of the last conversion
//   expired:        Int                   set by the expiry job: what was left at expiresAt
//   remaining:      Int                   points - converted - expired; stored because the atomic
//                                         guards and partial indexes need a plain field
//   earnedAt:       Date                  project completion / award time
//   expiresAt:      Date
//
// conversionRates                         immutable; a rate change is a new document
//   _id:            ObjectId
//   paise:          Int                   cash paid per `perPoints` points (100 per 1000 = ₹1 per 1000 points)
//   perPoints:      Int
//   effectiveFrom:  Date
//   createdBy:      ObjectId              admin who set it
//   createdAt:      Date


// Indexes
async function createRewardIndexes(db) {
  await db.collection('pointsAccounts').createIndexes([
    // Conversion and expiry debit the account by userId. Unique: one account per user.
    { key: { userId: 1 }, unique: true },
  ]);

  await db.collection('pointLots').createIndexes([
    // Idempotent earning: a redelivered "project completed" event cannot award twice.
    { key: { userId: 1,}},
    // Conversion: this user's live lots, soonest-expiring first. Partial, so used-up lots drop out.
    { key: { userId: 1, expiresAt: 1 } },
    // Expiry job: live lots past expiresAt, across all users.
    { key: { expiresAt: 1 } },
    // Monthly report: points earned this month.
    { key: { earnedAt: 1 } },
    // Monthly report: points converted this month.
    { key: { lastConvertedAt: 1 } },
    // Monthly report: points expired this month (expired lots have remaining 0, so the partial index above misses them).
    { key: { expiresAt: 1, expired: 1 } },
  ]);
}

module.exports = { createRewardIndexes };
