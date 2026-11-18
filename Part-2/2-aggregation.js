// Monthly finance report: per user, points earned / converted / expired in one month.
// Reads only pointLots (see schema.js)

// Month boundaries in IST.
function monthRange(year, month) {
  const pad = (n) => String(n).padStart(2, '0');
  const next = month === 12 ? [year + 1, 1] : [year, month + 1];
  return {
    from: new Date(`${year}-${pad(month)}-01T00:00:00+05:30`),
    to: new Date(`${next[0]}-${pad(next[1])}-01T00:00:00+05:30`),
  };
}

function monthlyPointsReport(db, year, month) {
  const { from, to } = monthRange(year, month);

  return db.collection('pointLots').aggregate([
    {
      $match: {
        $or: [
          { earnedAt: { $gte: from, $lt: to } },
          { lastConvertedAt: { $gte: from, $lt: to } },
          { expiresAt: { $gte: from, $lt: to }, expired: { $gt: 0 } },
        ],
      },
    },
    // Per lot: only the part that happened this month.
    {
      $project: {
        userId: 1,
        earned: {
          $cond: [{ $and: [{ $gte: ['$earnedAt', from] }, { $lt: ['$earnedAt', to] }] }, '$points', 0],
        },
        converted: {
          $cond: [{ $and: [{ $gte: ['$lastConvertedAt', from] }, { $lt: ['$lastConvertedAt', to] }] }, '$converted', 0],
        },
        expired: {
          $cond: [{ $and: [{ $gte: ['$expiresAt', from] }, { $lt: ['$expiresAt', to] }] }, '$expired', 0],
        },
      },
    },
    {
      $group: {
        _id: '$userId',
        earned: { $sum: '$earned' },
        converted: { $sum: '$converted' },
        expired: { $sum: '$expired' },
      },
    },
    {
      $project: {
        _id: 0,
        userId: '$_id',
        earned: 1,
        converted: 1,
        expired: 1,
      },
    },
    { $sort: { userId: 1 } },
  ], { allowDiskUse: true }).toArray();
}

module.exports = { monthlyPointsReport };
