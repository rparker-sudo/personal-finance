'use strict';
/*
 * Category groups (Budget, Cash flow and Reports) and flex-budget buckets.
 * Both are guessed from the category's name until you set them by hand.
 */
const GROUPS = ['Home', 'Bills', 'Food', 'Getting around', 'Family', 'Health', 'Fun & shopping', 'Money & fees', 'Other'];

const GUESS = [
  ['Food', /grocer|dining|restaurant|food|coffee|eating|take ?out/i],
  ['Getting around', /^gas$|gas\/|fuel|charging|transport|\bcar\b|auto|vehicle|parking|toll|transit/i],
  ['Bills', /utilit|electric|water|trash|sewer|internet|cable|wifi|phone|cell|subscri|streaming|insurance/i],
  ['Home', /hous|mortgage|\brent\b|\bhome\b|\bhoa\b|furnish|garden|yard/i],
  ['Family', /kid|child|preschool|daycare|school|tuition|education|\bpets?\b|\bdog\b|baby/i],
  ['Health', /health|medical|doctor|dental|personal care|hair|beauty|gym|fitness|pharmac/i],
  ['Fun & shopping', /shopping|entertain|travel|vacation|trip|gift|donation|hobb|clothes|clothing|amazon|christmas|holiday/i],
  ['Money & fees', /loan|fee|tax|interest|saving|debt/i],
];
const FIXED = /hous|mortgage|\brent\b|utilit|electric|water|trash|internet|cable|wifi|phone|cell|subscri|streaming|insurance|loan|car pay|preschool|daycare|tuition|\bhoa\b/i;
const NONMONTHLY = /tax|travel|vacation|trip|gift|donation|christmas|holiday|registration|car maint|annual|yearly/i;
const BUCKETS = ['fixed', 'nonmonthly', 'flex'];

const groupOf = c => c.grp || (c.kind === 'income' ? 'Income' : c.kind === 'transfer' ? 'Transfers' : (GUESS.find(([, re]) => re.test(c.name)) || ['Other'])[0]);
const bucketOf = c => c.bucket || (NONMONTHLY.test(c.name) ? 'nonmonthly' : FIXED.test(c.name) ? 'fixed' : 'flex');

module.exports = { GROUPS, BUCKETS, groupOf, bucketOf };
