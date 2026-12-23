'use strict';

function amount(n, label) { return n + ' ' + label + (n === 1 ? '' : 's'); }

function faultCountSummary({ count, incompleteTests, otherCodes }, showAllEntries = true) {
    const parts = [amount(count, 'fault')];
    if (showAllEntries && incompleteTests) parts.push(amount(incompleteTests, 'incomplete test'));
    if (showAllEntries && otherCodes) parts.push(amount(otherCodes, 'other code'));
    return parts.join(' · ');
}

module.exports = faultCountSummary;
