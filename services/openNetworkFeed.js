const YOURS_FEED_TABS = ['shorts', 'live', 'ripples'];

const getYoursFeedClause = (tab) => {
  switch (tab) {
    case 'shorts':
      return { kind: 'short' };
    case 'live':
      return { kind: { $ne: 'short' }, lifecycle: 'active' };
    case 'ripples':
      return { kind: { $ne: 'short' }, lifecycle: { $ne: 'active' } };
    default:
      return null;
  }
};

const getFeedSortField = (section) =>
  section === 'forYou' || section === 'yours' ? 'updatedAt' : 'createdAt';

module.exports = { YOURS_FEED_TABS, getYoursFeedClause, getFeedSortField };
