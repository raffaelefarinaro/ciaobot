"""Closed, immutable request-input forms and normalized answers."""

import pytest

from ciao.chat_actions import ChatActionError, validate_input_request, validate_input_answers


def test_mixed_form_is_copied_and_answers_normalized():
    fields = [
        {"id": "pick", "label": "Pick", "kind": "multi", "required": True,
         "choices": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}]},
        {"id": "note", "label": "Note", "kind": "text", "required": False},
    ]
    request = validate_input_request(" Question ", fields)
    fields[0]["choices"][0]["label"] = "changed"
    assert request.fields[0].choices[0].label == "A"
    assert validate_input_answers(request, {"pick": ["b", "a"], "note": " hi "}) == {
        "pick": ["a", "b"], "note": "hi"
    }


@pytest.mark.parametrize("answers", [
    {}, {"pick": ["a", "a"]}, {"pick": ["unknown"]}, {"pick": "a"},
    {"pick": ["a"], "extra": "x"}, {"pick": ["a"], "note": "x" * 2001},
])
def test_invalid_answers_are_rejected_without_echo(answers):
    request = validate_input_request("Question", [
        {"id": "pick", "label": "Pick", "kind": "multi", "required": True,
         "choices": [{"id": "a", "label": "A"}, {"id": "b", "label": "B"}]},
        {"id": "note", "label": "Note", "kind": "text", "required": False},
    ])
    with pytest.raises(ChatActionError):
        validate_input_answers(request, answers)
