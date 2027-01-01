# Business oracle

**Claude drafted the questions on 2027-01-01 because you asked. Change or replace them with the client's acceptance tests. You work out every answer yourself, from `scripts/sample-data.ts` or your own SQL, before asking the app.**

Rule for a match, decided before running (for example, money exact to the cent):

> _yours_

The set needs at least: one money total, one ranking or top N, one date edge (a month end or time zone), one empty result and one request across companies.

| # | From acceptance test | Asked by (company, role) | Question | Oracle answer | How you got it | Tool result | Screen showed | Match |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | Money total (draft) | Manager, company 1 | What is the total value of our stock, in rupees? | | | | | |
| 2 | Top N (draft) | Manager, company 1 | Which three products hold the most money in stock, highest first? | | | | | |
| 3 | Date edge and time zone (draft) | Staff or manager, company 1, between 00:00 and 05:00 Karachi time if you can | What date was PO 2 expected, and how many days late is it today? | | | | | |
| 4 | Empty result (draft) | Manager, company 1 | Which orders have we sent to Margalla Packaging? | | | | | |
| 5 | Across companies (only company 2 has it) (draft) | Manager, company 1 | How many DATES-1KG do we have? | | | | | |
| 6 | List with quantities (draft) | Manager, company 1 | Which products are at or below their reorder point, and how many of each should we order? | | | | | |
