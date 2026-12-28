#!/usr/bin/env python3
"""Tests for import_usfm.py's word splitting. Run: python3 import/test_import_usfm.py"""
import os, sys, unittest
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from import_usfm import parse_usfm_word_tokens


def words(text):
    return [(w['beg_q'], w['gloss'], w['pnc'], w['strong']) for w in parse_usfm_word_tokens(text)]


class WordSplitting(unittest.TestCase):
    def test_words_joined_by_a_dash(self):
        self.assertEqual(words(r'\w ground|strong="H127"\w*—\w man|strong="H120"\w*, along'),
                         [('', 'ground', '—', 'H127'), ('', 'man', ',', 'H120'), ('', 'along', '', None)])
        self.assertEqual(words(r'\w me|strong="H1"\w*?—\w lest|strong="H2"\w*'),
                         [('', 'me', '?—', 'H1'), ('', 'lest', '', 'H2')])
        self.assertEqual(words(r'\wj “\+w this|strong="G1"\+w*”\wj*—\w and|strong="G2"\w*'),
                         [('“', 'this', '”—', 'G1'), ('', 'and', '', 'G2')])

    def test_contractions_are_one_word(self):
        self.assertEqual(words(r'\w can|strong="G1410"\w*’\w t|strong="G3588"\w* \w go|strong="G1"\w*'),
                         [('', 'can’t', '', 'G1410'), ('', 'go', '', 'G1')])
        self.assertEqual(words(r'\+w camel|strong="H1581"\+w*’\+w s|strong="H1"\+w* hair'),
                         [('', 'camel’s', '', 'H1581'), ('', 'hair', '', None)])

    def test_only_the_ending_tagged(self):
        self.assertEqual(words(r'\w life|strong="G4561"\w*—isn’\w t|strong="G3588"\w* \w the|strong="G1722"\w*'),
                         [('', 'life', '—', 'G4561'), ('', 'isn’t', '', None), ('', 'the', '', 'G1722')])


if __name__ == '__main__':
    unittest.main()
