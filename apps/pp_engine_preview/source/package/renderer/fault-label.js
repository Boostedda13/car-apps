'use strict';

// Keep catalog text on the scan record. Only simplify unambiguous field
// separators or reporting phrases for the two-line Fault Codes display.
function faultLabel(code, meaning) {
    if (!meaning) return '';
    let text = meaning;
    const prefix = /^(?:DTC\s+)?(?:0x)?([0-9a-f]{6})(?:\s*[:-]\s*|\s+)(?=\S)/i.exec(text);
    if (prefix && prefix[1].toUpperCase() === code) text = text.slice(prefix[0].length);
    // Match the complete definition. The same number in another ECU or
    // an owner's corrected catalog may describe a different component.
    if (code === '12B304' && /^heating lambda sensor2 bank1, activation: open circuit$/i.test(text)) {
        return 'Bank 1 rear O2 sensor heater - open circuit';
    }
    if (code === '000100' && /^newdfc: no valid error code is applied$/i.test(text)) {
        return 'Diagnostic entry - no fault assigned';
    }
    if (code === 'B7F901' && /^(?:CID HW error proximity|CID hardware error: proximity)$/i.test(text)) {
        return 'Center display - proximity hardware fault';
    }
    if (text.includes(' - ')) return text;

    const fields = text.split(/\s*:\s+(?=\S)/);
    if (fields.length > 1 && fields.every((field) => field.trim())) {
        const condition = fields.pop();
        return fields.join(', ') + ' - ' + condition;
    }

    // Subjects with negation or modal verbs can reverse or qualify a report
    // ("did not report", "may report"). Leave those sentences intact.
    const report = /^(?:The )?([^.!?;:]+?) (?:has |have )?(?:reports|reported|detected|registered|recorded) (?:that )?(.+)$/i.exec(text);
    const state = report || /^(?:The )?([^.!?;:]+?) (?:is|are) ((?:not|too|above|below|outside|open|shorted|disconnected|unavailable|missing|implausible)\b.*)$/i.exec(text);
    if (state && !/\b(?:no|not|never|cannot|could|may|might|must|should|will|would|that|which|when|if|whether|while)\b|n't\b/i.test(state[1]) &&
        !/\b(?:is|are|was|were|be|been|being|had|to)$/i.test(state[1])) {
        return state[1] + ' - ' + state[2].replace(/\.$/, '');
    }
    return text;
}

module.exports = faultLabel;
