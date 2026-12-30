const TEST_PASSWORD = 'TestPass123!'

/** The item being prayed for. The next item's screen is drawn ahead of time, but hidden. */
const activeItemShouldBe = (name: string) => {
  cy.dataCy('item-name').should('be.visible').and('have.text', name)
}

const checkboxFor = (name: string) => (
  cy.contains('[data-cy="list-item"]', name).find('[data-cy="list-item-checkbox"] input')
)

describe('Prayer', () => {
  it('prays through the schedule, and keeps the prayers after reloading', () => {
    const uniqueId = Date.now().toString().slice(-6, -2)
    // Equally due, so they're scheduled in name order
    const names = ['Aragorn', 'Boromir', 'Celeborn'].map(name => `${name}_${uniqueId}`)
    names.forEach(name => {
      cy.createPerson({ name, prayerFrequency: 'daily' })
    })

    cy.page('prayer')
    cy.contains('Daily Goal: 0 / 3').should('be.visible')
    cy.checkA11y('[data-cy="page-content-prayer"]')

    // Leave part way through, then continue from the first person not yet prayed for
    cy.dataCy('start-prayer').should('have.text', 'Start').click()
    activeItemShouldBe(names[0])
    cy.checkA11y('[data-cy="page-content-prayer"]')
    cy.get('[aria-label="Next item"]').click()
    activeItemShouldBe(names[1])
    cy.dataCy('prayer-step-overview').click()
    cy.contains('Daily Goal: 1 / 3').should('be.visible')
    checkboxFor(names[0]).should('be.checked')
    checkboxFor(names[1]).should('not.be.checked')

    cy.dataCy('start-prayer').should('have.text', 'Continue').click()
    activeItemShouldBe(names[1])
    cy.get('[aria-label="Next item"]').click()
    activeItemShouldBe(names[2])
    cy.get('[aria-label="Finish prayer"]').click()

    cy.contains('All done!').should('be.visible')
    cy.contains('You prayed for 3 items today.').should('be.visible')
    cy.dataCy('keep-praying').should('be.disabled')
    cy.contains('button', 'Back to Overview').click()
    cy.contains('Daily Goal: 3 / 3').should('be.visible')

    cy.reload()
    cy.ensureAccount(TEST_PASSWORD)
    cy.contains('Daily Goal: 3 / 3', { timeout: 30000 }).should('be.visible')
    names.forEach(name => {
      checkboxFor(name).should('be.checked')
    })
  })
})
